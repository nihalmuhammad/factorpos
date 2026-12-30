/**
 * Dunch POS: orders from the QR code on a table, from the guest's phone to the kitchen ticket and
 * the table's bill. Dunch and the printer are small servers in this test; the till's own order
 * routes are the real ones.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-tables.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-orders-'));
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
const dunchOrders = require('../dunch/pos/server/orders');
const tables = require('../dunch/pos/server/tables');
const { savePlan } = require('../dunch/pos/server/plan');
const { setServerPort } = require('../main/server-state');
const { collectBills } = require('../dunch/pos/server/bills');
const { nextWaiting, markSent } = require('../dunch/pos/server/outbox');

const { keepOrders, linkDish, rejectOrder, reportOrders } = dunchOrders;
const {
  acceptTableOrder,
  chooseTable,
  placeTableOrders,
  reportTables,
  shownOrders,
  toPrint,
  waitingOrders,
} = tables;

const line = (itemId: string, name: string, quantity: number, price: number) => ({
  itemId,
  name,
  nameEn: name,
  nameAr: `ar ${name}`,
  quantity,
  unitPriceMinor: price,
  totalMinor: quantity * price,
  note: '',
});
const T5 = { id: 'dunch-5', name: '5', area: 'Hall' };
const arriving = (reference: string, more: object = {}) => ({
  reference,
  kind: 'table',
  type: 'dine_in',
  step: 'new',
  needsTap: true,
  sentAt: '2026-12-30T10:00:00Z',
  showAt: '2026-12-30T10:00:00Z',
  lateAt: '2099-12-30T10:05:00Z',
  wantedAt: null,
  table: T5,
  customer: { name: '', phone: '' },
  address: '',
  note: '',
  lines: [line('i-laban', 'Laban', 2, 500)],
  deliveryMinor: 0,
  discountMinor: 0,
  couponCode: null,
  totalMinor: 1000,
  currency: 'SAR',
  payment: 'cash',
  acceptedBy: null,
  ...more,
});

async function main() {
  const asked: any[] = [];
  let answer: (action: any) => object | null = () => ({ ok: true });
  const dunch = http.createServer((req: any, res: any) => {
    let text = '';
    req.on('data', (part: Buffer) => (text += part));
    req.on('end', () => {
      const [action] = JSON.parse(text).actions;
      asked.push(action);
      const result = answer(action);
      if (!result) return req.socket.destroy();
      res.end(JSON.stringify({ ok: true, results: [{ id: action.id, ...result }] }));
    });
  });
  await new Promise<void>((done) => dunch.listen(0, '127.0.0.1', done));
  process.env.DUNCH_POS_API = `http://127.0.0.1:${dunch.address().port}`;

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
  seedProduct(db, 'laban', 'food', 'Laban', 6);
  seedProduct(db, 'grill', 'food', 'Mixed Grill', 45);
  for (const [id, number, area] of [
    ['t5', 'T5', 'Terrace'],
    ['h5', '5', 'Hall'],
    ['h7', '7', 'Hall'],
  ]) {
    db.prepare('INSERT INTO tables (id, number, section) VALUES (?, ?, ?)').run(id, number, area);
  }
  saveLink({
    key: 'k',
    till: { id: 'mine', name: 'POS', manager: null },
    store: { id: 's', slug: 's', name: 'S' },
    connectedAt: '',
  });
  savePlan({
    state: 'ok',
    reason: null,
    stopsAt: null,
    plan: 'max',
    payUrl: '',
    features: { tableOrders: true },
  });

  // As in a shop with a kitchen printer
  set.run('auto_print_kot', 'true');
  const tickets: any[] = [];
  let printer = 200;
  const app = createApp({});
  app.use('/api/orders', dunchOrders.placeAtAgreedPrices, orderRoutes);
  app.use('/api/bills', billRoutes);
  app.post('/api/printers/print-kot', (req: any, res: any) => {
    if (printer === 200) tickets.push(req.body);
    res.status(printer).json({});
  });
  app.use((error: any, _req: any, res: any, _next: any) =>
    res.status(error.statusCode ?? 500).json({ error: error.message }),
  );
  const { baseUrl, server } = await startServer(app);
  setServerPort(Number(new URL(baseUrl).port));
  const call = (url: string, body: object, method = 'POST') =>
    api(baseUrl, `/api${url}`, { method, body, headers });
  const all = () => shownOrders('2000-01-01', '2999-01-01');
  const shown = (reference: string) => all().find((each: any) => each.reference === reference);
  const told = () => {
    reportOrders();
    reportTables([T5]);
    const rows = nextWaiting('actions', 50, null);
    for (const row of rows) markSent(row, null);
    return rows.map((row: any) => row.body);
  };
  const orders = () => db.prepare('SELECT * FROM orders ORDER BY id').all() as any[];

  // The first order of a table waits for staff, at the price the guest saw
  keepOrders([arriving('TB-1', { note: 'No ice' })]);
  await placeTableOrders();
  assert.equal(shown('TB-1').state, 'new');
  assert.equal(shown('TB-1').tillTableId, 'h5', 'the name and the area find the table');
  assert.equal(waitingOrders().count, 1);
  assert.deepEqual(await acceptTableOrder('TB-1', 'Ahmed', 'ahmed'), { ok: true, placed: true });
  const [first] = orders();
  assert.equal(first.type, 'dine_in');
  assert.equal(first.table_id, 'h5');
  assert.equal(first.user_id, 'ahmed');
  assert.equal(first.total, 10);
  assert.equal(first.special_instructions, 'No ice');
  assert.equal(asked[0].type, 'order.accept');
  assert.equal(asked[0].staff, 'Ahmed');
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].items.length, 1);
  assert.deepEqual(
    told().map((action: any) => [action.type, action.step ?? action.table]),
    [
      ['order.step', 'preparing'],
      ['table.open', { id: 'dunch-5' }],
    ],
  );
  assert.deepEqual(told(), []);

  // A waiter adds a dish: the guest's own order hasn't changed
  await call(`/orders/${first.id}/items`, { items: [{ product_id: 'grill', quantity: 1 }] });
  assert.deepEqual(told(), []);

  // The next order goes on the same bill by itself, and only its dishes are printed
  const second = arriving('TB-2', {
    needsTap: false,
    note: 'Spicy',
    showAt: new Date().toISOString(),
    lines: [line('i-grill', 'Mixed Grill', 1, 4000)],
    discountMinor: 500,
    couponCode: 'FIVE',
    totalMinor: 3500,
  });
  keepOrders([second]);
  assert.equal(waitingOrders().count, 0, 'nobody has to tap');
  await Promise.all([placeTableOrders(), acceptTableOrder('TB-2', 'Ahmed', 'ahmed')]);
  await placeTableOrders();
  assert.equal(orders().length, 1);
  assert.equal(orders()[0].total, 10 + 45 + 40 - 5);
  assert.equal(orders()[0].special_instructions, 'No ice\nSpicy');
  assert.equal(tickets.length, 2);
  assert.deepEqual(
    tickets[1].items.map((item: any) => [item.product_id, item.quantity]),
    [['grill', 1]],
  );
  assert.equal(asked.length, 2);
  told();

  // The price is only for the order Dunch sent, and only once
  const cheap = [{ product_id: 'grill', quantity: 9, price_override: { price: 1, reason: 'x' } }];
  const again = await call(`/orders/${first.id}/items`, { items: cheap, dunch_reference: 'TB-2' });
  assert.equal(again.status, 409);
  assert.equal((await call(`/orders/${first.id}/items`, { items: cheap })).status, 403);

  // Staff change a dish of the guest: only that order hears it
  const laban = db.prepare("SELECT id FROM order_items WHERE product_id = 'laban'").get() as any;
  const read = await api(baseUrl, `/api/orders/${first.id}`, { headers });
  const seen = read.data.order.items.find((item: any) => item.id === laban.id);
  const edited = await api(baseUrl, `/api/orders/${first.id}/items/${laban.id}/edit`, {
    method: 'PATCH',
    body: { quantity: 1, expected_edit_version: seen.edit_version },
    headers: { Authorization: `Bearer ${ownerToken}`, 'Idempotency-Key': 'edit-1' },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  const [change, ...nothing] = told();
  assert.deepEqual(nothing, []);
  assert.equal(change.type, 'order.change');
  assert.equal(change.reference, 'TB-1');
  assert.equal(change.totalMinor, 500);
  assert.equal(change.orderType, undefined);

  // Paid: one bill with the first order's number, and the table is closed
  const { bill } = (await call('/bills/generate', { order_id: first.id })).data;
  await call(`/bills/${bill.id}/payment`, { method: 'cash', amount: null });
  db.prepare("UPDATE orders SET status = 'completed' WHERE id = ?").run(first.id);
  collectBills();
  assert.equal(nextWaiting('bills', 9, null)[0].body.reference, 'TB-1');
  const closing = told();
  assert.ok(!closing.some((action: any) => action.step === 'delivered'));
  assert.deepEqual(closing.at(-1).table, { id: 'dunch-5' });
  assert.equal(closing.at(-1).type, 'table.close');
  assert.equal(shown('TB-2').state, 'closed');

  // One code for all tables: a typed name, first unknown, then chosen by staff
  const typed = { id: null, name: 'Window', area: '' };
  keepOrders([arriving('TB-3', { table: typed, needsTap: false })]);
  await placeTableOrders();
  assert.equal(waitingOrders().count, 1, 'staff have to say which table it is');
  assert.equal((await acceptTableOrder('TB-3', 'Ahmed', 'ahmed')).problem, 'unknown_table');
  assert.equal(asked.length, 2, 'Dunch is not asked yet');
  assert.equal(chooseTable('TB-3', 'nowhere'), false);
  assert.equal(chooseTable('TB-3', 'h7'), true);

  // No printer on the server: the screen prints it
  printer = 400;
  await placeTableOrders();
  assert.equal(orders().at(-1).table_id, 'h7');
  assert.equal(toPrint()[0].reference, 'TB-3');
  assert.equal(toPrint()[0].order.table.name, '7');
  assert.equal(toPrint()[0].order.items.length, 1);
  tables.printed('TB-3');
  assert.deepEqual(toPrint(), []);
  assert.deepEqual(told().at(-1).table, { name: '7', area: '' });

  // All its dishes cancelled at the till, then the table is empty
  db.prepare("UPDATE order_items SET status = 'cancelled' WHERE order_id = ?").run(
    orders().at(-1).id,
  );
  assert.equal(told()[0].type, 'order.cancel');
  db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(orders().at(-1).id);
  assert.deepEqual(
    told().map((action: any) => action.table.name),
    ['7', 'Window'],
  );

  // Accepted, but the till can't place it: it waits, and goes through later
  linkDish('i-laban', { productId: 'laban', variantId: null });
  keepOrders([arriving('TB-4')]);
  setServerPort(1);
  await acceptTableOrder('TB-4', 'Ahmed', 'ahmed').catch(() => {});
  assert.equal(shown('TB-4').state, 'accepted');
  setServerPort(Number(new URL(baseUrl).port));
  await placeTableOrders();
  assert.equal(shown('TB-4').state, 'placed');
  assert.equal(asked.filter((action: any) => action.reference === 'TB-4').length, 1);

  keepOrders([arriving('TB-5', { table: { id: 'x', name: 'T5', area: '' } })]);
  assert.equal((await rejectOrder('TB-5', 'Ahmed', 'Closed now')).ok, true);

  dunch.close();
  server.close();
  closeDatabase();
  console.log('Dunch POS tables: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
