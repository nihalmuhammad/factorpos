/**
 * Dunch POS: a delivery from "Choose driver" to the money the driver hands in. The till's own
 * order, bill and refund routes are the real ones.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-drivers.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-drivers-'));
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

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const {
  initTestDb,
  startServer,
  seedOwnerUser,
  seedCategory,
  seedProduct,
  api,
  now,
  createApp,
  closeDatabase,
} = require('./helpers/test-setup');
const { getJWTSecret } = require('../main/routes/auth');
const { orderRoutes } = require('../main/routes/orders');
const { billRoutes } = require('../main/routes/bills');
const { saveLink } = require('../dunch/pos/server/link');
const { placeAtAgreedPrices } = require('../dunch/pos/server/orders');
const drivers = require('../dunch/pos/server/drivers');
const payment = require('../dunch/pos/server/delivery-payment');
const { refundRoutes } = require('../main/routes/refunds');
const { paymentMethodRoutes } = require('../main/routes/payment-methods');
const { savePlan } = require('../dunch/pos/server/plan');
const { collectBills } = require('../dunch/pos/server/bills');
const { nextWaiting, markSent } = require('../dunch/pos/server/outbox');

const { chooseDriver, keepDrivers, listDrivers, reconcile, reconciliation, reportDeliveries } =
  drivers;
const SALIM = '11111111-1111-4111-8111-111111111111';
const RAFIQ = '22222222-2222-4222-8222-222222222222';

async function main() {
  const db = initTestDb();
  seedOwnerUser(db);
  db.prepare(
    `INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at)
     VALUES ('ahmed', 'Ahmed', 'a@test.com', 'x', 'cashier', 1, ?, ?)`,
  ).run(now(), now());
  const token = jwt.sign({ userId: 'ahmed', email: 'a@test.com', role: 'cashier' }, getJWTSecret());
  const headers = { Authorization: `Bearer ${token}` };
  const owner = db.prepare("SELECT id, email FROM users WHERE role = 'owner'").get() as any;
  const ownerToken = jwt.sign(
    { userId: owner.id, email: owner.email, role: 'owner' },
    getJWTSecret(),
  );
  const set = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  set.run('currency', 'SAR');
  set.run('country', 'SA');
  seedCategory(db, 'food', 'Food');
  seedProduct(db, 'grill', 'food', 'Mixed Grill', 40);
  saveLink({
    key: 'k',
    till: { id: 'mine', name: 'POS', manager: null },
    store: { id: 's', slug: 's', name: 'S' },
    connectedAt: '',
  });
  const plan = (state: string) =>
    savePlan({ state, reason: null, stopsAt: null, plan: 'max', payUrl: '', features: {} });
  plan('ok');

  const app = createApp({});
  app.use('/api/orders', placeAtAgreedPrices, drivers.driverAtPlacing, orderRoutes);
  app.use('/api/bills', payment.guardBills, billRoutes);
  app.use('/api/refunds', payment.guardRefunds, refundRoutes);
  app.use('/api/payment-methods', payment.guardMethods, paymentMethodRoutes);
  const { baseUrl, server } = await startServer(app);
  const ownerHeaders = { Authorization: `Bearer ${ownerToken}` };
  const call = (url: string, body: object, method = 'POST', as: object = headers) =>
    api(baseUrl, `/api${url}`, { method, body, headers: as });

  const names = [
    { id: SALIM, name: 'Salim', active: true, app: true },
    { id: RAFIQ, name: 'Rafiq', active: true, app: false },
  ];
  const news = (id: string, more: object = {}) => ({
    id,
    openedAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    failedAt: null,
    paid: null,
    lateToOpen: false,
    ...more,
  });
  keepDrivers(names, []);
  const told = () => {
    reportDeliveries();
    const rows = nextWaiting('actions', 50, null);
    for (const row of rows) markSent(row, null);
    return rows.map((row: any) => row.body);
  };
  const place = async (driverId: string | null, choice = 'cash', type = 'delivery') => {
    const { data, status } = await call('/orders', {
      type,
      items: [{ product_id: 'grill', quantity: 1 }],
      ...(type === 'delivery' && { delivery_address: 'Villa 12', expected_payment_method: choice }),
      ...(driverId && { dunch_driver_id: driverId }),
    });
    assert.ok(status < 300, JSON.stringify(data));
    return data.order;
  };
  const delivery = payment.deliveryMethodId();
  const withDelivery = { method: 'custom', payment_method_id: delivery, amount: 40 };
  const bill = async (order: any, how: object = withDelivery) => {
    const { bill } = (await call('/bills/generate', { order_id: order.id })).data;
    const paid = await call(`/bills/${bill.id}/payment`, how);
    return { ...bill, status: paid.status, answer: paid.data };
  };
  const idOf = (order: any) =>
    (db.prepare('SELECT id FROM dunch_deliveries WHERE order_id = ?').get(order.id) as any)?.id;
  const linesOf = (driverId: string) =>
    reconciliation().drivers.find((each: any) => each.id === driverId);

  // Only on delivery orders, and nobody can rename or remove it
  const table = await bill(await place(null, 'cash', 'takeaway'));
  assert.equal(table.status, 400);
  assert.equal(table.answer.code, 'delivery_only');
  const rename = await call(`/payment-methods/${delivery}`, { name: 'X' }, 'PUT', ownerHeaders);
  assert.equal(rename.status, 409);
  const listed = await api(baseUrl, '/api/payment-methods', { headers });
  const own = listed.data.payment_methods.find((each: any) => each.id === delivery);
  assert.equal(own.for_delivery, true);
  assert.equal(own.refund_only_here, undefined);

  // Chosen in the cart; Dunch hears of it with the bill, as the amount is final then
  const first = await place(SALIM);
  assert.deepEqual(told(), []);
  assert.equal(listDrivers().find((each: any) => each.id === SALIM).onTheWay, 1);
  const firstBill = await bill(first);
  assert.equal(firstBill.status, 200, JSON.stringify(firstBill.answer));
  const [give, ...nothing] = told();
  assert.deepEqual(nothing, []);
  assert.equal(give.type, 'delivery.give');
  assert.equal(give.driverId, SALIM);
  assert.equal(give.collectMinor, 4000);
  assert.equal(give.collect, 'cash');
  assert.equal(give.address, 'Villa 12');
  assert.deepEqual(give.lines, [{ name: 'Mixed Grill', quantity: 1 }]);
  assert.deepEqual(told(), [], 'only once');
  collectBills();
  assert.deepEqual(nextWaiting('bills', 9, null)[0].body.payments, [
    { method: 'delivery', amountMinor: 4000 },
  ]);

  // Without a driver it still shows, and gets one later; another one after that
  const second = await place(null, 'card');
  await bill(second);
  assert.deepEqual(
    reconciliation().noDriver.map((each: any) => [each.orderId, each.dueMinor]),
    [[second.id, 4000]],
  );
  assert.equal(chooseDriver(second.id, 'nobody'), 'driver');
  assert.equal(chooseDriver(second.id, RAFIQ), null);
  assert.deepEqual(reconciliation().noDriver, []);
  assert.equal(told()[0].collect, 'card');
  assert.equal(chooseDriver(second.id, SALIM), null);
  assert.equal(told()[0].driverId, SALIM);

  // Paid at the counter: nothing to collect
  const third = await place(SALIM);
  await bill(third, { method: 'card', amount: 40 });
  const atCounter = told()[0];
  assert.equal(atCounter.collect, 'paid');
  assert.equal(atCounter.collectMinor, 0);

  // Taken off the list again
  const fourth = await place(RAFIQ);
  await bill(fourth);
  told();
  assert.equal(chooseDriver(fourth.id, null), null);
  assert.equal(told()[0].type, 'delivery.take_back');
  assert.equal(chooseDriver(fourth.id, RAFIQ), null);
  assert.equal(told()[0].type, 'delivery.give');

  // What the driver's app says; a delivered one stays with its driver
  keepDrivers(names, [
    news(idOf(first), { deliveredAt: '2026-12-30T10:00:00Z', paid: 'card' }),
    news(idOf(second), { failedAt: '2026-12-30T10:00:00Z' }),
  ]);
  assert.equal(chooseDriver(first.id, RAFIQ), 'delivered');
  const salim = linesOf(SALIM);
  assert.deepEqual(
    salim.lines.map((each: any) => [each.orderId, each.status, each.choice, each.paid]),
    [
      [first.id, 'delivered', 'cash', 'card'],
      [second.id, 'failed', 'card', null],
      [third.id, 'given', 'cash', null],
    ],
  );
  assert.equal(salim.toCollectMinor, 4000);

  // Another try with the same driver: Dunch hears of it again, once
  assert.equal(chooseDriver(second.id, SALIM), null);
  assert.deepEqual(
    told().map((each: any) => [each.type, each.deliveryId]),
    [['delivery.give', idOf(second)]],
  );
  assert.deepEqual(told(), []);
  assert.equal(linesOf(SALIM).toCollectMinor, 8000);
  keepDrivers(names, [news(idOf(second), { failedAt: '2026-12-30T11:00:00Z' })]);

  // It came back and is refunded: the money was never in the drawer
  const secondBill = db.prepare('SELECT id FROM bills WHERE order_id = ?').get(second.id) as any;
  db.prepare('UPDATE users SET pin_hash = ? WHERE id = ?').run(
    bcrypt.hashSync('1234', 4),
    owner.id,
  );
  const forRefund = await api(baseUrl, `/api/payment-methods?bill_id=${secondBill.id}`, {
    headers,
  });
  assert.ok(forRefund.data.payment_methods.some((each: any) => each.refund_only_here));
  const refund = await call(
    '/refunds',
    {
      bill_id: secondBill.id,
      amount: 40,
      method: 'cash',
      approver_id: owner.id,
      override_pin: '1234',
    },
    'POST',
    ownerHeaders,
  );
  assert.equal(refund.status, 201, JSON.stringify(refund.data));
  const kept = db.prepare('SELECT method FROM refunds').get() as any;
  assert.equal(kept.method, 'Delivery');
  assert.equal(told()[0].type, 'delivery.returned');
  assert.equal(linesOf(SALIM).lines[1].status, 'returned');
  assert.equal(linesOf(SALIM).toCollectMinor, 4000);

  // The driver hands it in, 5 short: only with a reason, and the cash goes into the drawer
  const input = {
    driverId: SALIM,
    expectedMinor: 4000,
    cashMinor: 2500,
    cardMinor: 1000,
    reason: '',
  };
  assert.equal(reconcile({ ...input, expectedMinor: 1 }, 'ahmed').problem, 'changed');
  assert.equal(reconcile(input, 'ahmed').problem, 'reason_needed');
  assert.deepEqual(reconcile({ ...input, reason: 'Wrong change' }, 'ahmed'), { ok: true });
  const drawer = db.prepare('SELECT * FROM cash_drawer_movements').all() as any[];
  assert.deepEqual(
    drawer.map((each) => [each.movement_type, each.amount_cents, each.reason]),
    [['pay_in', 2500, 'Driver: Salim']],
  );
  const settled = told()[0];
  assert.equal(settled.type, 'driver.reconcile');
  assert.equal(settled.staff, 'Ahmed');
  assert.equal(settled.deliveryIds.length, 3);
  assert.deepEqual(
    [settled.expectedMinor, settled.cashMinor, settled.cardMinor],
    [4000, 2500, 1000],
  );
  assert.deepEqual(linesOf(SALIM).lines, []);
  assert.ok(linesOf(SALIM).reconciledAt);
  assert.equal(reconcile({ ...input, reason: 'x' }, 'ahmed').problem, 'nothing_to_settle');
  assert.equal(chooseDriver(first.id, RAFIQ), 'reconciled');
  const late = await call(
    `/bills/${firstBill.id}/payments/0/method`,
    { method: 'cash', reason: 'x' },
    'PATCH',
    ownerHeaders,
  );
  assert.equal(late.data.code, 'driver_reconciled');

  // The shift closes without settling Rafiq: the customers' details go, the money still waits
  db.prepare(
    `INSERT INTO cash_sessions (status, opened_by, opened_at, closed_at)
     VALUES ('closed', 'ahmed', '2026-12-30 00:00:00', '2999-01-01 00:00:00')`,
  ).run();
  assert.deepEqual(
    told().map((each: any) => [each.type, each.deliveryIds]),
    [['deliveries.close', [idOf(fourth)]]],
  );
  assert.deepEqual(told(), []);
  assert.equal(linesOf(RAFIQ).toCollectMinor, 4000);

  // Unpaid shop: a delivery typed in stays on this till
  plan('stopped');
  const fifth = await place(RAFIQ);
  await bill(fifth);
  assert.deepEqual(told(), []);
  assert.equal(linesOf(RAFIQ).toCollectMinor, 8000);
  plan('ok');
  assert.deepEqual(told(), []);

  server.close();
  closeDatabase();
  console.log('Dunch POS drivers: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
