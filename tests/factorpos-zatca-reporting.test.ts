/**
 * FactorPOS ZATCA reporting (roadmap phase 6): signed invoices and credit notes are
 * queued in the same transaction, reported to ZATCA with retries, and reviewed per day.
 * FATOORA is replaced by a local server whose answers the test controls.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/factorpos-zatca-reporting.test.ts
 */

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factorpos-zatca-reporting-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => '3.14.1-test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  api,
  assertEqualOrThrow,
  assertOrThrow,
  getResults,
  closeDatabase,
  now,
  installAndActivateTestTaxPack,
} = require('./helpers/test-setup');
// These run as the ZATCA edition (the KOT edition has no ZATCA features).
require('../main/edition').setEditionForTests('zatca');
const saudiVatPack = require('../main/tax-packs/community-saudi-arabia.json');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { zatcaRoutes } = require('../main/routes/zatca');
const { createFatooraClient } = require('../main/services/zatca/fatoora');
const { saveSigningCredential } = require('../main/services/zatca/credentials');
const { invoiceHash } = require('../main/services/zatca/signing');
const { setReportingClientForTests } = require('../main/services/zatca/reporting-worker');
const {
  backoffMs,
  reportingSummary,
  reportDueDocuments,
  pauseMs,
  withJitter,
  isThrottleError,
  PAUSE_BASE_MS,
  RECOVERY_ROUND_SIZE,
  isDuplicateResend,
  settleDuplicateResends,
} = require('../main/services/zatca/reporting');
const { FatooraError, parseRetryAfter } = require('../main/services/zatca/fatoora');
const { makeTestCredential } = require('./helpers/zatca-test-credential');

function setSetting(db: any, key: string, value: string) {
  db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
    key,
    value,
    now(),
  );
}

type Mode = 'ok' | 'warning' | 'reject' | 'duplicate' | 'down' | 'auth' | 'throttle' | 'cloudflare';

/** A stand-in for FATOORA's reporting endpoint. */
function fakeFatoora(credential: { certificate: string }, secret: string) {
  const state = {
    mode: 'ok' as Mode,
    requests: 0,
    received: [] as Array<{ uuid: string; xml: string }>,
  };
  const expectedAuth = () => {
    const token = Buffer.from(credential.certificate, 'utf8').toString('base64');
    return `Basic ${Buffer.from(`${token}:${secret}`).toString('base64')}`;
  };
  const server = http.createServer((req: any, res: any) => {
    let raw = '';
    req.on('data', (chunk: string) => (raw += chunk));
    req.on('end', () => {
      const send = (status: number, payload: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url !== '/invoices/reporting/single') return send(404, {});
      state.requests += 1;
      // Cloudflare in front of ZATCA answers with a web page, not JSON.
      if (state.mode === 'throttle') {
        res.writeHead(429, { 'Content-Type': 'text/html', 'Retry-After': '120' });
        return res.end('<!DOCTYPE html><title>Error 1015: You are being rate limited</title>');
      }
      if (state.mode === 'cloudflare') {
        res.writeHead(403, { 'Content-Type': 'text/html' });
        return res.end('<!DOCTYPE html><title>Attention Required! | Cloudflare</title>');
      }
      if (req.headers['clearance-status'] !== '0' || req.headers['accept-version'] !== 'V2') {
        return send(400, { message: 'bad headers' });
      }
      if (state.mode === 'auth' || req.headers.authorization !== expectedAuth()) {
        return send(401, {});
      }
      if (state.mode === 'down') return send(503, { message: 'Service unavailable' });
      const body = JSON.parse(raw);
      const xml = Buffer.from(body.invoice, 'base64').toString('utf8');
      state.received.push({ uuid: body.uuid, xml });
      if (invoiceHash(xml) !== body.invoiceHash || !xml.includes(body.uuid)) {
        return send(400, {
          validationResults: {
            status: 'ERROR',
            errorMessages: [{ code: 'invoiceHash_QRCODE_INVALID', message: 'hash mismatch' }],
            warningMessages: [],
          },
          reportingStatus: 'NOT_REPORTED',
        });
      }
      if (state.mode === 'reject') {
        return send(400, {
          validationResults: {
            status: 'ERROR',
            errorMessages: [{ code: 'BR-KSA-37', message: 'The seller address is invalid' }],
            warningMessages: [],
          },
          reportingStatus: 'NOT_REPORTED',
        });
      }
      // A resend after a lost reply: ZATCA already holds this invoice.
      if (state.mode === 'duplicate') {
        return send(409, {
          validationResults: {
            status: 'ERROR',
            errorMessages: [
              { code: 'Invoice-Errors', message: 'Invoice Hash Previously Submitted' },
            ],
            warningMessages: [],
          },
          reportingStatus: 'NOT_REPORTED',
        });
      }
      if (state.mode === 'warning') {
        return send(202, {
          validationResults: {
            status: 'WARNING',
            errorMessages: [],
            warningMessages: [{ code: 'BR-KSA-F-06', message: 'Check the item name' }],
          },
          reportingStatus: 'REPORTED',
        });
      }
      send(200, {
        validationResults: { status: 'PASS', errorMessages: [], warningMessages: [] },
        reportingStatus: 'REPORTED',
      });
    });
  });
  return { state, server };
}

async function main() {
  console.log('ZATCA reporting: queue, retries, verdicts, alerts and the daily review');
  console.log('='.repeat(72));

  const db = initTestDb();
  setSetting(db, 'country', 'SA');
  setSetting(db, 'currency', 'SAR');
  setSetting(db, 'timezone', 'Asia/Riyadh');
  setSetting(db, 'taxes_enabled', 'true');
  setSetting(db, 'business_name', 'Reporting Test Shop');
  setSetting(db, 'tax_registration_number', '399999999900003');
  for (const [key, value] of Object.entries({
    zatca_seller_crn: '1010010000',
    zatca_seller_street: 'King Fahd Road',
    zatca_seller_building_number: '2322',
    zatca_seller_district: 'Al Olaya',
    zatca_seller_city: 'Riyadh',
    zatca_seller_postal_code: '12211',
  }))
    setSetting(db, key, value);
  installAndActivateTestTaxPack(db, saudiVatPack);
  const { authHeader: ownerAuth } = seedOwnerUser(db);
  const { userId: managerId, authHeader: managerAuth } = seedManagerUser(db);
  seedCategory(db, 'cat-rep', 'Menu');
  seedProduct(db, 'prod-mandi', 'cat-rep', 'Mandi', 57.5, {
    tax_category_id: 'standard',
    tax_behavior: 'inclusive',
  });

  const credential = makeTestCredential();
  const secret = 'reporting-secret';
  const fatoora = fakeFatoora(credential, secret);
  await new Promise<void>((resolve) => fatoora.server.listen(0, '127.0.0.1', resolve));
  const fatooraUrl = `http://127.0.0.1:${fatoora.server.address().port}`;
  const clientFor = () => createFatooraClient(fatooraUrl);
  setReportingClientForTests(clientFor, { gapMs: 0 });
  const clearPause = () =>
    db.prepare("DELETE FROM settings WHERE key = 'zatca_reporting_pause'").run();

  const app = createApp({
    '/api/orders': orderRoutes,
    '/api/bills': billRoutes,
    '/api/refunds': refundRoutes,
    '/api/zatca': zatcaRoutes,
  });
  const { baseUrl, server } = await startServer(app);
  const zatca = (route: string, method = 'GET', body?: unknown) =>
    api(baseUrl, `/api/zatca${route}`, { method, body, headers: ownerAuth });
  const jobs = () =>
    db
      .prepare(
        `SELECT j.*, d.counter, d.document_type FROM zatca_reporting_jobs j
         JOIN zatca_fiscal_documents d ON d.id = j.document_id ORDER BY d.counter`,
      )
      .all() as any[];

  async function sale() {
    const order = await api(baseUrl, '/api/orders', {
      method: 'POST',
      body: { type: 'takeaway', items: [{ product_id: 'prod-mandi', quantity: 1 }] },
      headers: ownerAuth,
    });
    db.prepare("UPDATE order_items SET status = 'served' WHERE order_id = ?").run(
      order.data.order.id,
    );
    const bill = await api(baseUrl, '/api/bills/generate', {
      method: 'POST',
      body: { order_id: order.data.order.id },
      headers: ownerAuth,
    });
    const paid = await api(baseUrl, `/api/bills/${bill.data.bill.id}/payment`, {
      method: 'POST',
      body: { method: 'cash', amount: Number(bill.data.bill.total) },
      headers: ownerAuth,
    });
    assertEqualOrThrow(paid.status, 200, 'sale paid');
    return bill.data.bill;
  }

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Riyadh' }).format(new Date());

  try {
    console.log('\n─── Backoff ───');
    assertEqualOrThrow(backoffMs(1), 60_000, 'first retry after 1 minute');
    assertEqualOrThrow(backoffMs(3), 240_000, 'third retry after 4 minutes');
    assertEqualOrThrow(backoffMs(12), 3_600_000, 'retries are at most an hour apart');

    console.log('\n─── A till without an API secret keeps documents waiting ───');
    setSetting(db, 'zatca_environment', 'simulation');
    saveSigningCredential(db, { ...credential, environment: 'simulation' }, 'plain_test', now());
    const first = await sale();
    assertEqualOrThrow(jobs().length, 1, 'the signed invoice is queued');
    assertEqualOrThrow(jobs()[0].status, 'pending', 'queued as pending');
    {
      const res = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(res.status, 200, 'send runs');
      assertEqualOrThrow(res.data.result.retrying, 1, 'not sent without an API secret');
      assertOrThrow(
        /no ZATCA API secret/.test(res.data.documents[0].lastError),
        'the day view explains why',
      );
      assertEqualOrThrow(fatoora.state.received.length, 0, 'nothing reached ZATCA');
    }
    saveSigningCredential(db, { ...credential, environment: 'simulation' }, 'plain_test', now(), {
      apiSecret: secret,
    });

    console.log('\n─── ZATCA unavailable: retried with backoff ───');
    fatoora.state.mode = 'down';
    {
      const res = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(res.data.result.retrying, 1, 'kept for a retry');
      const job = jobs()[0];
      assertEqualOrThrow(job.status, 'pending', 'still pending');
      assertOrThrow(job.attempt_count >= 2, 'attempts counted');
      assertOrThrow(/unavailable/i.test(res.data.documents[0].lastError), 'ZATCA error shown');
      const scheduled = await api(baseUrl, '/api/zatca/reporting', { headers: ownerAuth });
      assertEqualOrThrow(scheduled.data.waiting, 1, 'still waiting');
      assertOrThrow(Boolean(res.data.result.pausedUntil), 'an unavailable ZATCA pauses reporting');
      assertOrThrow(Boolean(scheduled.data.pausedUntil), 'the summary shows the pause');
      const requests = fatoora.state.requests;
      const paused = await zatca('/reporting/send', 'POST', {});
      assertEqualOrThrow(paused.data.result.attempted, 0, 'sending by hand waits for the pause');
      assertEqualOrThrow(fatoora.state.requests, requests, 'nothing reached ZATCA while paused');
      clearPause();
      fatoora.state.mode = 'auth';
      const refused = await zatca('/reporting/send', 'POST', {});
      assertEqualOrThrow(refused.data.result.attempted, 1, 'sent once the pause is over');
      assertEqualOrThrow(jobs()[0].status, 'pending', 'refused credentials are retried too');
      assertEqualOrThrow(
        refused.data.result.pausedUntil,
        null,
        'refused credentials do not pause reporting',
      );
    }

    console.log('\n─── Accepted, accepted with warnings, rejected ───');
    fatoora.state.mode = 'ok';
    {
      const res = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(res.data.result.reported, 1, 'reported');
      assertEqualOrThrow(jobs()[0].status, 'reported', 'job reported');
      const bill = await api(baseUrl, `/api/bills/${first.id}`, { headers: ownerAuth });
      assertEqualOrThrow(bill.data.bill.fiscal?.reportingStatus, 'reported', 'bill shows reported');
      const sent = fatoora.state.received.at(-1)!;
      assertOrThrow(
        sent.xml.includes('<cbc:InvoiceTypeCode name="0200000">388<'),
        'the signed invoice was sent',
      );
    }
    fatoora.state.mode = 'warning';
    await sale();
    fatoora.state.mode = 'reject';
    const rejectedBill = await sale();
    {
      fatoora.state.mode = 'warning';
      await zatca('/reporting/send', 'POST', { document_ids: [jobs()[1].document_id] });
      fatoora.state.mode = 'reject';
      const res = await zatca('/reporting/send', 'POST', { date: today });
      const statuses = jobs().map((j) => j.status);
      assertEqualOrThrow(statuses.join(','), 'reported,warning,rejected', 'verdicts stored');
      const rejected = res.data.documents.find((d: any) => d.status === 'rejected');
      assertOrThrow(/BR-KSA-37/.test(rejected.errors.join(' ')), "ZATCA's errors are kept");
      const warned = res.data.documents.find((d: any) => d.status === 'warning');
      assertOrThrow(/BR-KSA-F-06/.test(warned.warnings.join(' ')), 'warnings are kept');
      assertEqualOrThrow(res.data.summary.rejected, 1, 'summary counts the rejection');
      const again = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(
        again.data.result.attempted,
        0,
        'rejected documents are not resent automatically',
      );
      fatoora.state.mode = 'ok';
      const resend = await zatca('/reporting/send', 'POST', {
        date: today,
        document_ids: [rejected.id],
      });
      assertEqualOrThrow(
        resend.data.result.reported,
        1,
        'the accountant can send a rejected one again',
      );
      void rejectedBill;
    }

    console.log('\n─── Refunds: the credit note is queued and reported ───');
    {
      const refund = await api(baseUrl, '/api/refunds', {
        method: 'POST',
        body: {
          bill_id: first.id,
          amount: 11.5,
          method: 'cash',
          reason: 'Wrong item',
          override_pin: '1234',
          approver_id: managerId,
        },
        headers: managerAuth,
      });
      assertEqualOrThrow(refund.status, 201, 'refund created');
      const credit = jobs().find((j) => j.document_type === 'simplified_credit_note');
      assertEqualOrThrow(credit?.status, 'pending', 'credit note queued');
      const res = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(res.data.result.reported, 1, 'credit note reported');
      assertOrThrow(
        fatoora.state.received.at(-1)!.xml.includes('>381</cbc:InvoiceTypeCode>'),
        'the credit note itself was sent',
      );
      const note = res.data.documents.find((d: any) => d.type === 'simplified_credit_note');
      assertOrThrow(/-CN\d+$/.test(note.number), 'credit note number shown');
    }

    console.log('\n─── 24-hour limit alerts ───');
    {
      fatoora.state.mode = 'down';
      await sale();
      const issued = Date.now();
      assertEqualOrThrow(reportingSummary(db, new Date(issued)).nearLimit, 0, 'fresh: no alert');
      const at13h = reportingSummary(db, new Date(issued + 13 * 3_600_000));
      assertEqualOrThrow(at13h.waiting, 1, 'one waiting');
      assertEqualOrThrow(at13h.nearLimit, 1, 'alert after 12 hours');
      const at25h = reportingSummary(db, new Date(issued + 25 * 3_600_000));
      assertEqualOrThrow(at25h.overdue, 1, 'overdue after 24 hours');
      assertEqualOrThrow(at25h.nearLimit, 0, 'not double-counted');
      const res = await zatca('/reporting');
      assertEqualOrThrow(res.status, 200, 'summary endpoint works');
      assertEqualOrThrow(res.data.waiting, 1, 'summary endpoint reports the waiting document');
      fatoora.state.mode = 'ok';
    }

    console.log('\n─── Daily review ───');
    {
      const day = await zatca(`/reporting/day?date=${today}`);
      assertEqualOrThrow(day.status, 200, 'day view');
      assertEqualOrThrow(day.data.documents.length, 5, "today's 4 invoices and 1 credit note");
      assertEqualOrThrow(day.data.reviewed, null, 'not reviewed yet');
      const bad = await zatca('/reporting/day?date=yesterday');
      assertEqualOrThrow(bad.status, 400, 'date is validated');
      const empty = await zatca('/reporting/review', 'POST', { date: '2020-01-01' });
      assertEqualOrThrow(empty.status, 409, 'an empty day cannot be marked reviewed');
      const reviewed = await zatca('/reporting/review', 'POST', { date: today });
      assertEqualOrThrow(reviewed.status, 200, 'day marked reviewed');
      assertOrThrow(Boolean(reviewed.data.reviewed?.by), 'reviewer recorded');
      assertOrThrow(
        reviewed.data.documents.some((d: any) => d.status === 'pending'),
        'reviewing does not change reporting',
      );
      const send = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(send.data.result.reported, 1, 'waiting document sent by hand');
      assertEqualOrThrow(send.data.summary.waiting, 0, 'nothing waiting');
    }

    console.log('\n─── ZATCA limiting requests: one pause for all, then small rounds ───');
    {
      assertEqualOrThrow(
        pauseMs(1, null, () => 0),
        PAUSE_BASE_MS,
        'first pause 15 minutes',
      );
      assertEqualOrThrow(
        pauseMs(2, null, () => 0),
        2 * PAUSE_BASE_MS,
        'then 30 minutes',
      );
      assertEqualOrThrow(
        pauseMs(5, null, () => 0),
        3_600_000,
        'at most an hour',
      );
      assertEqualOrThrow(
        pauseMs(1, 120_000, () => 0),
        120_000,
        'Retry-After is respected',
      );
      assertEqualOrThrow(
        pauseMs(1, 120_000, () => 1),
        144_000,
        'jitter only lengthens a pause',
      );
      assertEqualOrThrow(
        withJitter(60_000, () => 0),
        48_000,
        'retry jitter -20%',
      );
      assertEqualOrThrow(
        withJitter(60_000, () => 1),
        72_000,
        'retry jitter +20%',
      );
      assertEqualOrThrow(parseRetryAfter('120'), 120_000, 'Retry-After in seconds');
      assertEqualOrThrow(
        parseRetryAfter(new Date(Date.now() + 60_000).toUTCString()) > 50_000,
        true,
        'Retry-After as a date',
      );
      assertOrThrow(isThrottleError(new FatooraError('x', 429)), '429 pauses');
      assertOrThrow(isThrottleError(new FatooraError('x', 502)), '502 pauses');
      assertOrThrow(isThrottleError(new FatooraError('x', 503)), 'timeouts and no network pause');
      assertOrThrow(
        isThrottleError(new FatooraError('x', 403, { errorPage: true })),
        'a Cloudflare block page pauses',
      );
      assertOrThrow(!isThrottleError(new FatooraError('x', 401)), 'refused credentials do not');

      clearPause();
      fatoora.state.mode = 'throttle';
      for (let i = 0; i < 5; i += 1) await sale();
      const waitingIds = jobs()
        .filter((j) => j.status === 'pending')
        .map((j) => j.document_id);
      assertEqualOrThrow(waitingIds.length, 5, 'five documents waiting');
      const before = fatoora.state.requests;
      const started = Date.now();
      const res = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(fatoora.state.requests - before, 1, 'the round stops at the first 429');
      assertEqualOrThrow(res.data.result.deferred, 4, 'the other four wait');
      const until = new Date(`${res.data.result.pausedUntil.replace(' ', 'T')}Z`).getTime();
      assertOrThrow(
        until - started >= 119_000 && until - started <= 146_000,
        'the pause follows Retry-After',
      );
      assertEqualOrThrow(res.data.summary.pausedUntil, res.data.result.pausedUntil, 'day view');
      const tries = jobs().filter((j) => waitingIds.includes(j.document_id) && j.attempt_count > 0);
      assertEqualOrThrow(tries.length, 1, 'only the document actually sent counts a try');
      const again = await zatca('/reporting/send', 'POST', {
        date: today,
        document_ids: [waitingIds[3]],
      });
      assertEqualOrThrow(again.data.result.attempted, 0, '"Send again" waits for the pause too');
      assertEqualOrThrow(fatoora.state.requests - before, 1, 'still one request');

      // After the pause: a few per round until ZATCA answers normally, then full rounds.
      fatoora.state.mode = 'ok';
      const afterPause = new Date(until + 1_000);
      const small = await reportDueDocuments(db, clientFor, { now: afterPause, gapMs: 0 });
      assertEqualOrThrow(small.attempted, RECOVERY_ROUND_SIZE, 'a small round after a pause');
      assertEqualOrThrow(small.reported, RECOVERY_ROUND_SIZE, 'reported');
      assertEqualOrThrow(small.deferred, 5 - RECOVERY_ROUND_SIZE, 'the rest wait a round');
      const rest = await reportDueDocuments(db, clientFor, { now: afterPause, gapMs: 0 });
      assertEqualOrThrow(rest.reported, 5 - RECOVERY_ROUND_SIZE, 'the rest go next round');
      assertEqualOrThrow(reportingSummary(db).pausedUntil, null, 'no longer paused');

      // A Cloudflare block page (403, no Retry-After) pauses for at least 15 minutes.
      fatoora.state.mode = 'cloudflare';
      await sale();
      await sale();
      const blockedAt = Date.now();
      const blocked = await zatca('/reporting/send', 'POST', {});
      const blockedUntil = new Date(
        `${blocked.data.result.pausedUntil.replace(' ', 'T')}Z`,
      ).getTime();
      assertOrThrow(blockedUntil - blockedAt >= PAUSE_BASE_MS - 2_000, '403 page: 15-minute pause');
      assertEqualOrThrow(blocked.data.result.attempted, 1, 'one request, then stop');
      fatoora.state.mode = 'ok';
      clearPause();
      const done = await zatca('/reporting/send', 'POST', {});
      assertEqualOrThrow(done.data.result.reported, 2, 'sent once the pause is cleared');
    }

    console.log('\n─── A resend ZATCA already holds counts as reported ───');
    {
      assertOrThrow(
        isDuplicateResend(['Invoice-Errors: Invoice Hash Previously Submitted']),
        'the message the tills show',
      );
      assertOrThrow(
        isDuplicateResend(['invoice hash was previously submitted']),
        'other case and wording',
      );
      assertOrThrow(!isDuplicateResend([]), 'no errors is not a duplicate');
      assertOrThrow(
        !isDuplicateResend([
          'Invoice-Errors: Invoice Hash Previously Submitted',
          'BR-KSA-37: The seller address is invalid',
        ]),
        'another error alongside still needs checking',
      );
      assertOrThrow(
        !isDuplicateResend(['BR-KSA-61: The previous invoice hash (PIH) is invalid']),
        'a previous-invoice-hash error is not a duplicate',
      );

      clearPause();
      fatoora.state.mode = 'duplicate';
      const rejectedBefore = reportingSummary(db).rejected;
      await sale();
      const id = jobs().at(-1).document_id;
      const res = await zatca('/reporting/send', 'POST', { date: today });
      assertEqualOrThrow(res.data.result.reported, 1, 'counted as reported');
      assertEqualOrThrow(res.data.result.rejected, 0, 'not counted as rejected');
      assertEqualOrThrow(jobs().at(-1).status, 'reported', 'stored as reported');
      assertEqualOrThrow(
        res.data.summary.rejected,
        rejectedBefore,
        'the banner count is unchanged',
      );
      const doc = res.data.documents.find((d: any) => d.id === id);
      assertEqualOrThrow(doc.status, 'reported', 'day view: Reported');
      assertEqualOrThrow(doc.alreadyReported, true, 'day view: with the note');
      assertEqualOrThrow(doc.errors.length, 0, 'the duplicate error is not shown as a problem');

      // Rows stored before this fix: moved once, other rejections left alone.
      fatoora.state.mode = 'ok';
      await sale();
      await sale();
      const [dup, real] = jobs().slice(-2);
      const verdict = (errors: string[]) =>
        JSON.stringify({
          httpStatus: 409,
          status: 'ERROR',
          reportingStatus: 'NOT_REPORTED',
          errors,
          warnings: [],
        });
      const store = db.prepare(
        'UPDATE zatca_reporting_jobs SET status = ?, response_json = ? WHERE document_id = ?',
      );
      store.run(
        'review',
        verdict(['Invoice-Errors: Invoice Hash Previously Submitted']),
        dup.document_id,
      );
      store.run(
        'rejected',
        verdict(['BR-KSA-37: The seller address is invalid']),
        real.document_id,
      );
      const before = reportingSummary(db).rejected;
      assertEqualOrThrow(settleDuplicateResends(db), 1, 'one stored duplicate moved');
      assertEqualOrThrow(reportingSummary(db).rejected, before - 1, 'the banner drops it');
      const after = jobs();
      assertEqualOrThrow(
        after.find((j) => j.document_id === dup.document_id).status,
        'reported',
        'needs-checking duplicate is now reported',
      );
      assertEqualOrThrow(
        after.find((j) => j.document_id === real.document_id).status,
        'rejected',
        'a real rejection stays rejected',
      );
      assertEqualOrThrow(settleDuplicateResends(db), 0, 'running again changes nothing');
      const view = await zatca(`/reporting/day?date=${today}`);
      const fixed = view.data.documents.find((d: any) => d.id === dup.document_id);
      assertEqualOrThrow(fixed?.alreadyReported, true, 'day view shows the note for a fixed row');
    }

    console.log('\n─── Off: nothing new is queued, and reporting endpoints need a login ───');
    {
      setSetting(db, 'zatca_environment', 'disabled');
      const before = jobs().length;
      await sale();
      assertEqualOrThrow(jobs().length, before, 'no job while issuance is off');
      const anon = await api(baseUrl, '/api/zatca/reporting');
      assertEqualOrThrow(anon.status, 401, 'login required');
    }
  } finally {
    server.close();
    fatoora.server.close();
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }

  const { passed, failed } = getResults();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
