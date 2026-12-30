/**
 * Dunch POS: WhatsApp orders on the till, from arriving to the bill. Dunch is a small server in
 * this test; the till's own order routes are the real ones, used by a cashier.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-orders.test.ts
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
const { waitingOrders } = require('../dunch/pos/server/tables');
const { collectBills } = require('../dunch/pos/server/bills');
const { nextWaiting, markSent } = require('../dunch/pos/server/outbox');

const { acceptOrder, keepOrders, linkDish, listOrders, rejectOrder, reportOrders } = dunchOrders;
const line = (itemId: string, name: string, quantity: number, price: number) => ({
  itemId,
  name: `ar ${name}`,
  nameEn: name,
  nameAr: `ar ${name}`,
  quantity,
  unitPriceMinor: price,
  totalMinor: quantity * price,
  note: '',
});
const arriving = (reference: string, more: object = {}) => ({
  reference,
  kind: 'whatsapp',
  type: 'delivery',
  step: 'new',
  customer: { name: 'Sara', phone: '966500000001' },
  address: 'Building 12',
  note: 'Call first',
  lines: [line('i-half', 'Tikka (Half)', 2, 2200), line('i-grill', 'Mix Grill', 1, 4500)],
  deliveryMinor: 1000,
  discountMinor: 890,
  couponCode: 'TEN',
  totalMinor: 9010,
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
  const set = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  set.run('currency', 'SAR');
  set.run('country', 'SA');
  seedCategory(db, 'food', 'Food');
  seedProduct(db, 'tikka', 'food', 'Tikka', 40);
  for (const [id, name, price] of [
    ['half', 'Half', 25],
    ['full', 'Full', 40],
  ]) {
    db.prepare(
      `INSERT INTO product_variants (id, product_id, name, price, is_active, sort_order, created_at, updated_at)
       VALUES (?, 'tikka', ?, ?, 1, 1, ?, ?)`,
    ).run(id, name, price, now(), now());
  }
  seedProduct(db, 'grill', 'food', 'Mixed Grill', 45);
  saveLink({
    key: 'k',
    till: { id: 'mine', name: 'POS', manager: null },
    store: { id: 's', slug: 's', name: 'S' },
    connectedAt: '',
  });
  const app = createApp({});
  app.use('/api/orders', dunchOrders.placeAtAgreedPrices, orderRoutes);
  app.use('/api/bills', billRoutes);
  const { baseUrl, server } = await startServer(app);
  const call = (url: string, body: object, method = 'POST') =>
    api(baseUrl, `/api${url}`, { method, body, headers });
  const place = (cart: any, more: object = {}) =>
    call('/orders', {
      type: cart.orderType,
      customer_id: cart.customerId,
      delivery_address: cart.deliveryAddress || undefined,
      external_order_id: cart.externalOrderId,
      waived_charge_ids: cart.waivedChargeIds,
      items: cart.items.map((item: any) => ({
        product_id: item.productId,
        variant_id: item.variantId ?? undefined,
        quantity: item.quantity,
      })),
      ...more,
    });
  const told = () => {
    reportOrders();
    const rows = nextWaiting('actions', 50, null);
    for (const row of rows) markSent(row, null);
    return rows.map((row: any) => row.body);
  };
  const shown = (reference: string) =>
    listOrders('2000', '2100').find((order: any) => order.reference === reference);

  // A dish the till doesn't know keeps the order from being accepted, until it is linked
  keepOrders([arriving('WA-1')]);
  assert.deepEqual(shown('WA-1').unknownDishes, [{ itemId: 'i-grill', name: 'Mix Grill' }]);
  assert.equal((await acceptOrder('WA-1', 'Ahmed')).problem, 'unknown_dish');
  assert.equal(asked.length, 0);
  assert.equal(linkDish('i-grill', { productId: 'tikka', variantId: null }), false, 'needs a size');
  assert.equal(linkDish('i-grill', { productId: 'grill', variantId: null }), true);

  // The answer gets lost: the same action again, so Dunch does it once
  answer = () => null;
  await assert.rejects(acceptOrder('WA-1', 'Ahmed'), { name: 'DunchUnreachable' });
  assert.equal(shown('WA-1').state, 'new');
  answer = () => ({ ok: true });
  const { cart } = await acceptOrder('WA-1', 'Ahmed');
  assert.equal(asked.length, 2);
  assert.equal(asked[0].id, asked[1].id);
  assert.equal(asked[1].staff, 'Ahmed');
  assert.equal(cart.orderType, 'delivery');
  assert.equal(cart.customer.name, 'Sara');
  assert.deepEqual(cart.items[0], {
    productId: 'tikka',
    variantId: 'half',
    quantity: 2,
    price: 22,
    note: '',
  });
  keepOrders([arriving('WA-1')]); // a poll that was already on its way
  assert.equal(shown('WA-1').state, 'accepted');
  assert.equal((await acceptOrder('WA-1', 'Ahmed')).cart.customerId, cart.customerId, 'again');
  assert.equal(asked.length, 2, 'opening it again asks Dunch nothing');

  // Placed by a cashier at the customer's prices, with the fee and the coupon
  const { status, data } = await place(cart);
  assert.equal(status, 201, JSON.stringify(data));
  assert.equal(data.order.total, 90.1);
  assert.equal(data.order.delivery_charge, 10);
  assert.equal(data.order.discount_amount, 8.9);
  assert.equal((await place(cart)).status, 409, 'one WhatsApp order is one till order');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 1);
  assert.deepEqual(
    told().map((action: any) => [action.type, action.step]),
    [['order.step', 'preparing']],
    'nothing changed, so the customer hears nothing',
  );
  assert.deepEqual(told(), []);

  // A cashier still can't change any other price
  const sneaky = { ...cart, externalOrderId: 'WA-9' };
  const items = [
    { product_id: 'grill', quantity: 1, price_override: { price: 1, reason: 'WhatsApp price' } },
  ];
  assert.equal((await place(sneaky, { items })).status, 403);

  // Staff add a dish: Dunch gets the whole order, and it adds up
  const added = await call(`/orders/${data.order.id}/items`, {
    items: [{ product_id: 'grill', quantity: 1 }],
  });
  assert.ok(added.status < 300, JSON.stringify(added.data));
  const [change] = told();
  assert.equal(change.type, 'order.change');
  assert.equal(change.orderType, undefined);
  const sum = change.lines.reduce((all: number, each: any) => all + each.totalMinor, 0);
  assert.equal(sum, 4400 + 4500 + 4500);
  assert.equal(change.totalMinor, sum + change.deliveryMinor - change.discountMinor);
  assert.ok(change.lines.every((each: any) => each.itemId && each.nameAr));
  assert.deepEqual(told(), []);

  // Its bill counts as a WhatsApp sale
  const { bill } = (await call('/bills/generate', { order_id: data.order.id })).data;
  await call(`/bills/${bill.id}/payment`, { method: 'cash', amount: null });
  collectBills();
  assert.equal(nextWaiting('bills', 9, null)[0].body.reference, 'WA-1');

  // Pickup: ready, then collected
  const pickup = { type: 'pickup', address: '', deliveryMinor: 0, discountMinor: 0 };
  keepOrders([arriving('WA-2', pickup), arriving('WA-3', pickup)]);
  const second = (await place((await acceptOrder('WA-2', 'Ahmed')).cart)).data.order;
  assert.equal(second.type, 'takeaway');
  assert.equal(second.total, 89);
  told();
  db.prepare("UPDATE orders SET status = 'ready' WHERE id = ?").run(second.id);
  assert.deepEqual(
    told().map((action: any) => action.step),
    ['ready'],
  );
  db.prepare("UPDATE orders SET status = 'completed' WHERE id = ?").run(second.id);
  assert.deepEqual(
    told().map((action: any) => action.step),
    ['delivered'],
  );
  assert.equal(shown('WA-2').state, 'closed');

  // Cancelled at the till
  const third = (await place((await acceptOrder('WA-3', 'Ahmed')).cart)).data.order;
  told();
  db.prepare(
    "UPDATE orders SET status = 'cancelled', cancellation_reason = 'No answer' WHERE id = ?",
  ).run(third.id);
  const [cancel] = told();
  assert.equal(cancel.type, 'order.cancel');
  assert.equal(cancel.reason, 'No answer');
  assert.ok(cancel.manager);

  // Two dishes of the store are one dish here: each keeps its own price
  const lines = [line('i-small', 'Small Grill', 1, 3000), line('i-big', 'Big Grill', 1, 6000)];
  keepOrders([arriving('WA-7', { ...pickup, lines, totalMinor: 9000 })]);
  linkDish('i-small', { productId: 'grill', variantId: null });
  linkDish('i-big', { productId: 'grill', variantId: null });
  const twoPrices = (await acceptOrder('WA-7', 'Ahmed')).cart;
  const asShown = twoPrices.items.map((item: any) => ({
    product_id: item.productId,
    quantity: item.quantity,
    price_override: { price: item.price, reason: 'WhatsApp price' },
  }));
  const seventh = (await place(twoPrices, { items: asShown })).data.order;
  assert.equal(seventh.total, 90);
  assert.deepEqual(
    told().map((action: any) => action.type),
    ['order.step'],
  );

  // Another till was first; one is rejected; one nobody saw
  const theirs = { step: 'accepted', acceptedBy: { staff: 'Omar', tillId: 'other', at: '' } };
  keepOrders([arriving('WA-4'), arriving('WA-5'), arriving('WA-6')]);
  assert.deepEqual(waitingOrders(), { count: 0, late: false, toPrint: 0 }, 'no time to show yet');
  answer = () => ({ ok: false, problem: 'taken', order: arriving('WA-4', theirs) });
  assert.deepEqual(await acceptOrder('WA-4', 'Ahmed'), {
    ok: false,
    problem: 'taken',
    acceptedBy: 'Omar',
  });
  assert.equal(shown('WA-4').state, 'taken');
  assert.equal(shown('WA-5').state, 'new', 'the others still wait');
  answer = () => ({ ok: true });
  assert.equal((await rejectOrder('WA-5', 'Ahmed', 'Sold out')).ok, true);
  assert.equal(asked.at(-1).reason, 'Sold out');
  assert.equal((await acceptOrder('WA-5', 'Ahmed')).problem, 'closed');
  keepOrders([]);
  assert.equal(shown('WA-6').result, 'missed');

  dunch.close();
  server.close();
  closeDatabase();
  console.log('Dunch POS orders: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
