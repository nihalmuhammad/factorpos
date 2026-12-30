/**
 * Dunch POS: support tickets go to Dunch through the same queue and screen as in FactorPOS.
 * Dunch is a small server in this test, and each round is started by hand.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-tickets.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-tickets-'));
const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-app-'));
fs.writeFileSync(
  path.join(appDir, 'package.json'),
  '{"factorposEdition":"dunch","dunchTestBuild":true}',
);
const electron = {
  app: {
    isPackaged: true,
    getPath: () => dir,
    getAppPath: () => appDir,
    getVersion: () => 'test',
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text, 'utf8'),
    decryptString: (bytes: Buffer) => Buffer.from(bytes).toString('utf8'),
  },
};
Module._load = function (request: string) {
  return request === 'electron' ? electron : originalLoad.apply(this, arguments as any);
};

const { createApp, initTestDb, seedOwnerUser, closeDatabase } = require('./helpers/test-setup');
const request = require('supertest');
const { getDatabase } = require('../main/db');
const { supportTicketRoutes } = require('../main/routes/support-ticket');
const relay = require('../main/services/factorpos-ticket-relay');
const { saveLink } = require('../dunch/pos/server/link');
const { steps } = require('../dunch/pos/server/sync');

const received: any[] = [];
const dunch = { status: 200, body: null as unknown };

async function main() {
  const server = http.createServer((req: any, res: any) => {
    let text = '';
    req.on('data', (part: Buffer) => (text += part));
    req.on('end', () => {
      const ticket = JSON.parse(text);
      received.push({ url: req.url, key: req.headers.authorization, ticket });
      const body = dunch.body ?? {
        ok: true,
        supportCode: `DP-20261230-${ticket.id.slice(0, 6).toUpperCase()}`,
      };
      res.writeHead(dunch.status).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  process.env.DUNCH_POS_API = `http://127.0.0.1:${server.address().port}`;
  const { authHeader } = seedOwnerUser(initTestDb());
  const app = createApp({ '/api/support-ticket': supportTicketRoutes });

  const submit = async (subject: string, more = {}) => {
    const sent = await request(app)
      .post('/api/support-ticket')
      .set(authHeader)
      .send({ subject, message: 'The kitchen printer stopped.', severity: 'high', ...more });
    assert.equal(sent.status, 202, JSON.stringify(sent.body));
    return sent.body.client_ticket_id as string;
  };
  const status = async (id: string) =>
    (await request(app).get(`/api/support-ticket/${id}/status`).set(authHeader)).body;

  // Never the shop tills' sheet, even with its address in the settings
  const set = getDatabase().prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)');
  set.run(
    relay.SUPPORT_TICKET_URL_SETTING,
    'https://script.google.com/macros/s/AKfycbTestDeployment123/exec',
  );
  set.run(relay.SUPPORT_TICKET_SECRET_SETTING, 'secret');
  assert.equal(relay.isTicketRelayConfigured(), false);

  // Not connected yet: it waits
  const first = await submit('Printer', {
    contact_name: 'Ahmed',
    contact_email: 'ahmed@example.com',
    log_tail: 'line one\nline two',
  });
  await steps.tickets();
  assert.equal(received.length, 0);
  assert.equal((await status(first)).status, 'pending');

  // Connected. No answer, too many today, an unknown key: it stays and is sent later
  saveLink({
    key: 'k',
    till: { id: 't', name: 'POS', manager: null },
    store: { id: 'store-1', slug: 'saffron', name: 'Saffron Kitchen' },
    connectedAt: '',
  });
  for (const [code, name] of [
    [503, 'DunchUnreachable'],
    [429, 'DunchUnreachable'],
    [401, 'DunchDisconnected'],
  ] as const) {
    Object.assign(dunch, { status: code, body: { ok: false, problem: 'busy' } });
    await assert.rejects(steps.tickets(), { name });
    const waiting = await status(first);
    assert.equal(waiting.status, 'failed');
    assert.notEqual(waiting.last_error, relay.REFUSED_TICKET);
  }
  // An answer without a support code isn't proof that it arrived
  Object.assign(dunch, { status: 200, body: { ok: true } });
  await assert.rejects(steps.tickets(), { name: 'DunchUnreachable' });

  dunch.body = null;
  await steps.tickets();
  const { url, key, ticket } = received.at(-1);
  assert.equal(url, '/tickets');
  assert.equal(key, 'Bearer k');
  assert.equal(ticket.id, first);
  assert.ok(Math.abs(Date.now() - Date.parse(ticket.at)) < 60_000, ticket.at);
  assert.equal(ticket.subject, 'Printer');
  assert.equal(ticket.importance, 'high');
  assert.equal(ticket.about, 'support.general');
  assert.equal(ticket.contact.email, 'ahmed@example.com');
  assert.equal(ticket.log, 'line one\nline two');
  assert.ok(ticket.details.platform);
  const delivered = await status(first);
  assert.equal(delivered.status, 'delivered');
  assert.match(delivered.support_code, /^DP-20261230-/);
  const count = received.length;
  await steps.tickets();
  assert.equal(received.length, count, 'sent once');

  // The made-up address of a PIN-only owner is no address to answer
  getDatabase().prepare("UPDATE users SET email = 'some-id@pos.invalid'").run();
  const profile = await request(app).get('/api/support-ticket/profile').set(authHeader);
  assert.equal(profile.body.contact_email, '');

  // Refused: never sent again, and it doesn't hold up the next one
  const refused = await submit('Refused');
  Object.assign(dunch, { status: 400, body: { ok: false, problem: 'invalid' } });
  await steps.tickets();
  assert.deepEqual(await status(refused), {
    status: 'failed',
    support_code: null,
    last_error: relay.REFUSED_TICKET,
  });
  Object.assign(dunch, { status: 200, body: null });
  const next = await submit('Next');
  await steps.tickets();
  await steps.tickets();
  assert.equal((await status(next)).status, 'delivered');
  assert.equal(received.filter((each) => each.ticket.id === refused).length, 1);

  server.close();
  closeDatabase();
  console.log('Dunch POS tickets: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
