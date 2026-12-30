/**
 * Dunch POS: what waits to be sent, news from Dunch, and the plan. Dunch is a small server in
 * this test, and each round is started by hand.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-sync.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-sync-'));
const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-app-'));
fs.writeFileSync(path.join(appDir, 'package.json'), '{"dunchTestBuild":true}');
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

const { initTestDb, closeDatabase } = require('./helpers/test-setup');
const { getDatabase } = require('../main/db');
const { queueAction, queueLatest, waitingCount } = require('../dunch/pos/server/outbox');
const { saveLink, readLink } = require('../dunch/pos/server/link');
const { currentPlan, planAllows, setDisconnected } = require('../dunch/pos/server/plan');
const { currentNews, steps, syncState } = require('../dunch/pos/server/sync');

const PLAN = {
  state: 'ok',
  reason: null,
  stopsAt: null,
  plan: 'max',
  payUrl: 'https://dunch.app/pay',
  features: { riderApp: true, tableOrders: true },
};
const STORE = { id: 'store-1', slug: 'saffron', name: 'Saffron Kitchen' };
const dunch = { plan: PLAN as any, storeVersion: 1, status: 200, orders: [] as any[] };
/** What Dunch keeps: ids handled once, and the newest version of each bill. */
const handled: string[] = [];
const bills = new Map<string, number>();
const calls: { path: string; size: number; tag?: string }[] = [];
let loseAnswer = false;

function answer(url: string, body: any): { status?: number; body?: unknown } {
  if (url === '/store') {
    return {
      body: { ok: true, store: STORE, till: { id: 't', name: 'Counter 9', manager: null } },
    };
  }
  if (url === '/poll') {
    const { plan, storeVersion, orders } = dunch;
    return { body: { ok: true, plan, storeVersion, menuVersion: 1, orders } };
  }
  const list = body[url.slice(1)] as any[];
  if (list.some((each) => each.broken)) return { status: 400, body: { ok: false } };
  if (url === '/bills' && dunch.plan.state === 'stopped') {
    return { body: { ok: false, problem: 'not_allowed' } };
  }
  const results = list.map((each) => {
    if (url === '/bills') bills.set(each.id, Math.max(each.version, bills.get(each.id) ?? 0));
    else if (!handled.includes(each.id)) handled.push(each.id);
    return each.type === 'order.step'
      ? { id: each.id, ok: false, problem: 'wrong_step' }
      : { id: each.id, ok: true };
  });
  return { body: { ok: true, results } };
}

const types = () =>
  handled.map(
    (id) =>
      JSON.parse(getDatabase().prepare('SELECT body FROM dunch_outbox WHERE id = ?').get(id).body)
        .type,
  );

async function main() {
  const server = http.createServer((req: any, res: any) => {
    let text = '';
    req.on('data', (part: Buffer) => (text += part));
    req.on('end', () => {
      const body = JSON.parse(text || '{}');
      const tag = req.headers['if-none-match'];
      const size = Object.values(body).flat().length;
      calls.push({ path: req.url, size, tag });
      if (dunch.status !== 200) {
        res.writeHead(dunch.status, { 'retry-after': '7' });
        return res.end('{"ok":false}');
      }
      const made = answer(req.url, body);
      if (loseAnswer) return req.socket.destroy();
      const etag = `"${JSON.stringify(made.body).length}"`;
      if (req.url === '/poll' && tag === etag) return res.writeHead(304).end();
      res.writeHead(made.status ?? 200, { etag }).end(JSON.stringify(made.body));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  process.env.DUNCH_POS_API = `http://127.0.0.1:${server.address().port}`;
  initTestDb();

  // Not connected: nothing is asked, and there is only basic billing
  await steps.poll();
  assert.equal(calls.length, 0);
  assert.equal(currentPlan().state, 'stopped');
  saveLink({
    key: 'k',
    till: { id: 't', name: 'POS', manager: null },
    store: STORE,
    connectedAt: '',
  });

  // News, and the shop's name when it changed
  dunch.orders = [{ reference: 'WA-1' }];
  await steps.poll();
  assert.equal(currentNews().orders[0].reference, 'WA-1');
  assert.ok(planAllows('riderApp'));
  assert.equal(readLink().till.name, 'Counter 9');
  const before = calls.length;
  await steps.poll();
  assert.equal(calls.length, before + 1, 'the store is not read again');
  assert.ok(calls.at(-1)?.tag, 'asks only for changes');
  assert.equal(currentNews().orders.length, 1, 'nothing new keeps the list');

  // Actions go in order, and a lost answer sends the same ones again
  queueAction('order.accept', 'Ahmed', { reference: 'WA-1' });
  queueAction('order.step', 'Ahmed', { reference: 'WA-1', step: 'preparing' });
  queueAction('delivery.give', 'Ahmed', { customer: { name: 'Sara', phone: '966500000001' } });
  loseAnswer = true;
  await assert.rejects(steps.actions());
  assert.equal(waitingCount('actions'), 3, 'kept until Dunch says it has them');
  loseAnswer = false;
  await steps.actions();
  assert.equal(waitingCount('actions'), 0, 'a refused one does not hold up the rest');
  assert.deepEqual(types(), ['order.accept', 'order.step', 'delivery.give'], 'once, in order');
  const kept = JSON.stringify(getDatabase().prepare('SELECT * FROM dunch_outbox').all());
  assert.ok(!kept.includes('Sara') && !kept.includes('966500000001'), 'no customer details stay');
  assert.ok(kept.includes('wrong_step'));

  // One that Dunch can't read is taken out, the others arrive
  queueAction('driver.save', 'Ahmed');
  queueAction('driver.save', 'Ahmed', { broken: true });
  queueAction('table.open', 'Ahmed');
  await steps.actions();
  assert.equal(waitingCount('actions'), 0);
  assert.deepEqual(types().slice(3), ['driver.save', 'table.open']);

  // Bills: only the newest state waits, and an older one never replaces it
  queueLatest('bills', { id: 'b1', version: 1 });
  queueLatest('bills', { id: 'b1', version: 3 });
  queueLatest('bills', { id: 'b1', version: 2 });
  await steps.bills();
  assert.deepEqual([...bills], [['b1', 3]]);
  queueLatest('bills', { id: 'b1', version: 3 });
  assert.equal(waitingCount('bills'), 0, 'sent already');
  queueLatest('bills', { id: 'b1', version: 4 });
  assert.equal(waitingCount('bills'), 1, 'a refund sends it again');

  // The plan stops between two polls: bills wait, the driver's total waits for them
  dunch.plan = { ...PLAN, state: 'stopped', reason: 'unpaid' };
  await assert.rejects(steps.bills());
  assert.equal(waitingCount('bills'), 1);
  await steps.poll();
  assert.ok(!planAllows('riderApp'));
  queueAction('driver.reconcile', 'Ahmed');
  queueAction('deliveries.close', 'Ahmed');
  await steps.actions();
  assert.equal(types().at(-1), 'deliveries.close');
  assert.equal(waitingCount('actions'), 1, 'driver.reconcile waits');
  const asked = calls.length;
  await steps.bills();
  assert.equal(calls.length, asked, 'nothing is sent while stopped');
  for (let i = 0; i < 230; i++) queueLatest('bills', { id: `old-${i}`, version: 100 + i });

  // Paid: 100 bills a call, the newest first, then the driver's total
  dunch.plan = PLAN;
  await steps.poll();
  await steps.actions();
  assert.equal(waitingCount('actions'), 1, 'still waits for the bills');
  await steps.bills();
  assert.ok(bills.has('old-229') && !bills.has('old-0'));
  assert.equal(calls.at(-1)?.size, 100);
  await steps.bills();
  await steps.bills();
  assert.equal(waitingCount('bills'), 0);
  assert.equal(bills.size, 231);
  assert.equal(bills.get('b1'), 4);
  await steps.actions();
  assert.equal(types().at(-1), 'driver.reconcile');

  // No internet, or Dunch is down: the last plan stays, for as long as it takes
  dunch.status = 503;
  await assert.rejects(steps.poll(), (error: any) => error.retryAfterMs === 7000);
  assert.equal(currentPlan().state, 'ok');

  // Disconnected by the owner: 7 days as before, then basic billing
  dunch.status = 401;
  await assert.rejects(steps.poll(), { name: 'DunchDisconnected' });
  setDisconnected(true);
  assert.equal(syncState().disconnected, true);
  assert.ok(planAllows('riderApp'));
  getDatabase()
    .prepare("UPDATE settings SET value = ? WHERE key = 'dunch_disconnected_at'")
    .run(new Date(Date.now() - 8 * 24 * 3600_000).toISOString());
  assert.equal(currentPlan().state, 'stopped');
  dunch.status = 200;
  await steps.poll();
  assert.equal(currentPlan().state, 'ok', 'connected again');

  server.close();
  closeDatabase();
  console.log('Dunch POS sync: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
