/**
 * FactorPOS: dishes marked as sold out on a shop till. Off until the owner turns it on.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/factorpos-sold-out.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const dir = require('fs').mkdtempSync(
  require('path').join(require('os').tmpdir(), 'factorpos-sold-out-'),
);
const electron = {
  app: { isPackaged: false, getPath: () => dir, getVersion: () => 'test' },
  safeStorage: { isEncryptionAvailable: () => false },
};
Module._load = function (request: string) {
  return request === 'electron' ? electron : originalLoad.apply(this, arguments as any);
};
const { setEditionForTests } = require('../main/edition');
setEditionForTests('zatca');
const jwt = require('jsonwebtoken');
const {
  initTestDb,
  startServer,
  seedOwnerUser,
  api,
  createApp,
  closeDatabase,
} = require('./helpers/test-setup');
const { getJWTSecret } = require('../main/routes/auth');
const { productRoutes } = require('../main/routes/products');
const { settingsRoutes } = require('../main/routes/settings');
const { soldOutOn } = require('../shared/edition');

async function main() {
  const db = initTestDb();
  seedOwnerUser(db);
  const owner = db.prepare("SELECT id, email FROM users WHERE role = 'owner'").get() as any;
  const token = jwt.sign({ userId: owner.id, email: owner.email, role: 'owner' }, getJWTSecret());
  const app = createApp({});
  app.use('/api/products', productRoutes);
  app.use('/api/settings', settingsRoutes);
  const { baseUrl, server } = await startServer(app);
  const call = (method: string, path: string, body?: object) =>
    api(baseUrl, path, { method, body, headers: { Authorization: `Bearer ${token}` } });
  const listed = async (id: string) =>
    (await call('GET', '/api/products?active=1')).data.products.find((each: any) => each.id === id);

  const { id } = (await call('POST', '/api/products', { name: 'Hummus', price: 10 })).data.product;
  assert.equal((await call('POST', `/api/products/${id}/sold-out`, { soldOut: true })).status, 200);
  assert.equal((await listed(id)).sold_out, undefined, 'a till without it changes nothing');

  assert.equal((await call('PUT', '/api/settings/sold_out_page', { value: 'yes' })).status, 400);
  assert.equal((await call('PUT', '/api/settings/sold_out_page', { value: 'on' })).status, 200);
  assert.equal((await listed(id)).sold_out, true);
  assert.equal(
    (await call('POST', `/api/products/${id}/sold-out`, { soldOut: false })).status,
    200,
  );
  assert.equal((await listed(id)).sold_out, false);

  const wrong = [
    [`/api/products/${id}/sold-out`, { soldOut: 'yes' }, 400],
    [`/api/products/${id}/sold-out`, { soldOut: true, variantId: 'no-such-size' }, 404],
    ['/api/products/no-such-dish/sold-out', { soldOut: true }, 404],
  ] as const;
  for (const [path, body, status] of wrong) {
    assert.equal((await call('POST', path, body)).status, status);
  }
  assert.equal(soldOutOn('zatca', undefined), false);
  assert.equal(soldOutOn('kot', 'on'), true);
  assert.equal(soldOutOn('dunch', undefined), true);

  server.close();
  closeDatabase();
  console.log('Sold out: all checks passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
