/**
 * Dunch POS: the sales the owner sees in the dashboard. Bills are made, split, paid, refunded
 * and cancelled through the till's own routes, in Kuwaiti dinar (3 decimals).
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-bills.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-bills-'));
Module._load = function (request: string) {
  return request === 'electron'
    ? { app: { isPackaged: true, getPath: () => dir, getVersion: () => 'test' } }
    : originalLoad.apply(this, arguments as any);
};

const bcrypt = require('bcryptjs');
const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  seedCategory,
  seedProduct,
  seedCustomer,
  seedTable,
  api,
  closeDatabase,
} = require('./helpers/test-setup');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { refundRoutes } = require('../main/routes/refunds');
const { collectBills } = require('../dunch/pos/server/bills');
const { markSent, nextWaiting, waitingCount } = require('../dunch/pos/server/outbox');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/;

/** What is new for Dunch, as if it was sent. */
function news(): any[] {
  assert.equal(collectBills(), true);
  const rows = nextWaiting('bills', 100, null);
  for (const row of rows) markSent(row, null);
  return rows.map((row: any) => row.body);
}

async function main() {
  const db = initTestDb();
  const owner = seedOwnerUser(db);
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(
    bcrypt.hashSync('1234', 4),
    owner.userId,
  );
  const set = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  set.run('currency', 'KWD');
  set.run('country', 'KW');
  set.run('timezone', 'Asia/Kuwait');
  set.run('business_day_start_time', '04:00');
  set.run('split_checks_enabled', 'true');
  seedCategory(db, 'food', 'Food');
  seedProduct(db, 'mandi', 'food', 'Chicken Mandi', 1.25);
  seedProduct(db, 'tea', 'food', 'Karak', 0.15);
  seedCustomer(db, 'c1', 'Sara Ahmed', '96550000001');
  seedTable(db, 't1', 7);
  db.prepare("UPDATE tables SET number = '7', floor = 'Family' WHERE id = 't1'").run();
  const { baseUrl, server } = await startServer(
    createApp({
      '/api/orders': orderRoutes,
      '/api/bills': billRoutes,
      '/api/refunds': refundRoutes,
    }),
  );
  const post = async (url: string, body: unknown, method = 'POST') => {
    const answer = await api(baseUrl, `/api${url}`, { method, body, headers: owner.authHeader });
    assert.ok(answer.status < 300, `${url}: ${JSON.stringify(answer.data)}`);
    return answer.data;
  };
  const order = async (fields: object) => {
    const items = [
      { product_id: 'mandi', quantity: 2 },
      { product_id: 'tea', quantity: 1 },
    ];
    const made = (await post('/orders', { items, ...fields })).order;
    db.prepare("UPDATE order_items SET status = 'served' WHERE order_id = ?").run(made.id);
    return made;
  };
  const generate = async (made: any) =>
    (await post('/bills/generate', { order_id: made.id })).bill as any;
  const stored = (id: number) => db.prepare('SELECT * FROM bills WHERE id = ?').get(id) as any;

  // Nothing is sent before a bill is paid in full
  const first = await order({ type: 'delivery', customer_id: 'c1', delivery_charge: 0.5 });
  const bill = await generate(first);
  assert.deepEqual(news(), []);
  await post(`/bills/${bill.id}/payment`, { method: 'cash', amount: 1 });
  assert.deepEqual(news(), [], 'half paid');
  await post(`/bills/${bill.id}/payment`, { method: 'card', amount: null });
  const [paid, ...more] = news();
  assert.equal(more.length, 0);
  assert.match(paid.id, UUID);
  assert.equal(paid.number, bill.bill_number);
  assert.equal(paid.state, 'paid');
  assert.equal(paid.type, 'delivery');
  assert.equal(paid.currency, 'KWD');
  assert.equal(paid.subtotalMinor, 2650);
  assert.equal(paid.deliveryMinor, 500, 'the delivery fee is no dish');
  assert.equal(paid.totalMinor, Math.round(stored(bill.id).total * 1000));
  assert.deepEqual(paid.lines, [
    { name: 'Chicken Mandi', quantity: 2, totalMinor: 2500 },
    { name: 'Karak', quantity: 1, totalMinor: 150 },
  ]);
  assert.deepEqual(paid.payments, [
    { method: 'cash', amountMinor: 1000 },
    { method: 'card', amountMinor: paid.totalMinor - 1000 },
  ]);
  assert.ok(!/Sara|9655/.test(JSON.stringify(paid)), 'no customer details');
  assert.deepEqual(news(), [], 'the same bill is not sent twice');
  await post(`/bills/${bill.id}/markPrinted`, {});
  assert.deepEqual(news(), [], 'printing changes nothing for the dashboard');

  // A refund in the same second still counts as newer
  const refund = { override_pin: '1234', approver_id: owner.userId, reason: 'Cold' };
  await post('/refunds', { bill_id: bill.id, amount: 0.4, method: 'cash', ...refund });
  const [refunded] = news();
  assert.equal(refunded.id, paid.id);
  assert.ok(refunded.version > paid.version);
  assert.equal(refunded.state, 'paid');
  assert.equal(refunded.refunds.length, 1);
  assert.match(refunded.refunds[0].id, UUID);
  assert.equal(refunded.refunds[0].amountMinor, 400);
  assert.equal(refunded.refunds[0].method, 'cash');
  assert.equal(refunded.refunds[0].reason, 'Cold');

  // Split at the table: each paid part is a sale of its own
  const table = await order({ type: 'dine_in', table_id: 't1' });
  const whole = await generate(table);
  const [a, b] = table.items;
  const split = await post(`/bills/${whole.id}/split-check`, {
    checks: [
      {
        label: 'A',
        items: [
          { order_item_id: a.id, quantity: 1 },
          { order_item_id: b.id, quantity: 1 },
        ],
      },
      { label: 'B', items: [{ order_item_id: a.id, quantity: 1 }] },
    ],
  });
  assert.deepEqual(news(), []);
  await post(`/bills/${split.bills[1].id}/payment`, { method: 'cash', amount: null });
  const [part] = news();
  assert.deepEqual(part.table, { name: '7', area: 'Family' });
  assert.deepEqual(part.lines, [{ name: 'Chicken Mandi', quantity: 1, totalMinor: 1250 }]);
  await post(`/bills/${split.bills[0].id}/payment`, { method: 'cash', amount: null });
  const [rest] = news();
  assert.equal(rest.totalMinor + part.totalMinor, Math.round(whole.total * 1000));

  // Cancelled before it was paid: Dunch never hears of it. After: it comes out of the sales.
  const mistake = await generate(await order({ type: 'takeaway' }));
  const cancel = db.prepare("UPDATE orders SET status = 'cancelled', updated_at = ? WHERE id = ?");
  const second = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
  cancel.run(second(), mistake.order_id);
  assert.deepEqual(news(), []);
  cancel.run(second(), first.id);
  const [gone] = news();
  assert.equal(gone.id, paid.id);
  assert.equal(gone.state, 'cancelled');
  assert.ok(gone.version > refunded.version);

  // 1:30 at night still belongs to the evening before
  const late = db.prepare(
    `INSERT INTO bills (bill_number, order_id, total, payment_status, payment_details,
       paid_at, created_at, updated_at) VALUES (?, ?, 1, 'paid', ?, ?, ?, ?)`,
  );
  const cash = '[{"method":"cash","amount":1}]';
  const night = '2026-12-28 22:30:00';
  late.run('N-1', table.id, cash, night, night, second());
  const [evening] = news();
  assert.equal(evening.day, '2026-12-28');
  assert.equal(evening.issuedAt, '2026-12-28T22:30:00.000Z');

  // The first time: a long history goes part by part, also when many changed in one second
  for (let i = 0; i < 450; i++) late.run(`H-${i}`, table.id, cash, night, night, night);
  db.prepare("DELETE FROM settings WHERE key = 'dunch_bills_seen'").run();
  assert.equal(collectBills(), false);
  assert.equal(collectBills(), false);
  assert.equal(collectBills(), true);
  assert.equal(waitingCount('bills'), 450, 'only what Dunch does not have yet');

  server.close();
  closeDatabase();
  console.log('Dunch POS bills: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
