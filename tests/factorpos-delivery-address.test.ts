/**
 * FactorPOS: the first delivery address typed for a customer is saved on the
 * customer, so the next delivery order starts with it. A saved address is never
 * replaced, and other order types never touch it.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factorpos-delivery-address-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  seedCategory,
  seedProduct,
  seedCustomer,
  api,
  assertEqualOrThrow,
  assertOrThrow,
  getResults,
  resetCounters,
  closeDatabase,
} = require('./helpers/test-setup');
const { orderRoutes } = require('../main/routes/orders');

async function main() {
  console.log('Integration Test: FactorPOS delivery address is remembered');
  console.log('='.repeat(62));
  resetCounters();

  const db = initTestDb();
  const owner = seedOwnerUser(db);
  seedCategory(db, 'cat-delivery', 'Delivery');
  seedProduct(db, 'prod-biryani', 'cat-delivery', 'Biryani', 15, { tax_type: 'none' });
  seedCustomer(db, 'cust-new', 'New Customer', '0550000001');
  seedCustomer(db, 'cust-saved', 'Saved Customer', '0550000002');
  db.prepare('UPDATE customers SET address = ? WHERE id = ?').run('Saved street 1', 'cust-saved');

  const app = createApp({ '/api/orders': orderRoutes });
  const { baseUrl, server } = await startServer(app);
  const place = (body: Record<string, unknown>) =>
    api(baseUrl, '/api/orders', {
      method: 'POST',
      headers: owner.authHeader,
      body: { items: [{ product_id: 'prod-biryani', quantity: 1 }], ...body },
    });
  const addressOf = (id: string) =>
    (db.prepare('SELECT address FROM customers WHERE id = ?').get(id) as { address: string | null })
      .address;

  try {
    const takeaway = await place({ type: 'takeaway', customer_id: 'cust-new' });
    assertEqualOrThrow(takeaway.status, 201, 'takeaway order created');
    assertEqualOrThrow(addressOf('cust-new'), null, 'a takeaway order saves no address');

    const first = await place({
      type: 'delivery',
      customer_id: 'cust-new',
      delivery_address: '  2727 Prince Naif Rd, Al Khalidiyah  ',
    });
    assertEqualOrThrow(first.status, 201, 'delivery order created');
    assertEqualOrThrow(
      addressOf('cust-new'),
      '2727 Prince Naif Rd, Al Khalidiyah',
      'the first delivery address becomes the saved address',
    );

    const second = await place({
      type: 'delivery',
      customer_id: 'cust-new',
      delivery_address: 'Somewhere else today',
    });
    assertEqualOrThrow(second.status, 201, 'second delivery order created');
    assertEqualOrThrow(
      addressOf('cust-new'),
      '2727 Prince Naif Rd, Al Khalidiyah',
      'a saved address is never replaced',
    );

    const saved = await place({
      type: 'delivery',
      customer_id: 'cust-saved',
      delivery_address: 'Office today',
    });
    assertEqualOrThrow(saved.status, 201, 'delivery for a customer with an address');
    assertEqualOrThrow(addressOf('cust-saved'), 'Saved street 1', 'existing address kept');

    const order = db
      .prepare('SELECT delivery_address FROM orders WHERE customer_id = ? ORDER BY id DESC')
      .get('cust-saved') as { delivery_address: string };
    assertOrThrow(order.delivery_address === 'Office today', 'the order keeps its own address');
  } finally {
    server.close();
    closeDatabase();
  }

  const { failed } = getResults();
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
