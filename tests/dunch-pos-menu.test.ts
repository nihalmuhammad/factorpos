/**
 * Dunch POS: one menu for the till and the online store. The till's own product routes are the
 * real ones; Dunch is a small server here that follows its rules (menu part of the contract).
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-menu.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-menu-'));
const appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-app-'));
fs.writeFileSync(
  path.join(appDir, 'package.json'),
  '{"dunchTestBuild":true,"factorposEdition":"dunch"}',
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
const { saveLink } = require('../dunch/pos/server/link');
const { savePlan } = require('../dunch/pos/server/plan');
const menu = require('../dunch/pos/server/menu');

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const PLAIN = { nameAr: '', description: '', descriptionAr: '', hidden: false };
const size = (itemId: string, priceMinor: number | null, name = '') => ({
  itemId,
  name,
  nameAr: '',
  priceMinor,
  offerMinor: null,
  soldOut: false,
  minimumQuantity: 1,
});
const dunch = {
  version: 5,
  categories: [
    { id: 'c-grill', name: 'Grills', nameAr: '' },
    { id: 'c-tea', name: 'Tea', nameAr: '' },
  ],
  dishes: [] as any[],
  answers: new Map<string, any>(),
  sent: [] as any[],
  reads: 0,
  loseAnswer: false,
};
/** The owner changes a dish in the dashboard. */
const inDashboard = (id: string, fields: object) => {
  const dish = dunch.dishes.find((each) => each.id === id);
  Object.assign(dish, fields, { changedAt: new Date().toISOString() });
  dunch.version += 1;
};

function change(one: any): any {
  if (dunch.answers.has(one.id)) return dunch.answers.get(one.id);
  const { id } = one;
  const dish = dunch.dishes.find(
    (each) => each.id === one.dishId || each.sizes.some((s: any) => s.itemId === one.itemId),
  );
  const answer = (() => {
    if (one.newDish) {
      const made = one.newDish;
      if (dunch.dishes.some((each) => each.name === made.name)) {
        return { id, ok: false, problem: 'duplicate_name' };
      }
      let category = made.categoryId;
      if (!category) {
        category = `c-${made.category.name.toLowerCase()}`;
        dunch.categories.push({ id: category, name: made.category.name, nameAr: '' });
      }
      const dishId = `d-${made.name.toLowerCase()}`;
      const sizes = made.sizes.map((each: any, index: number) => ({
        ...size(`${dishId}-${index}`, each.priceMinor, each.name ?? ''),
        soldOut: each.soldOut,
      }));
      dunch.dishes.push({
        ...PLAIN,
        ...made,
        id: dishId,
        categoryId: category,
        sizes,
        changedAt: new Date().toISOString(),
      });
      return { id, ok: true, dishId, itemIds: sizes.map((each: any) => each.itemId) };
    }
    if (one.categoryId && !one.dishId) {
      Object.assign(
        dunch.categories.find((each) => each.id === one.categoryId)!,
        {
          name: one.name,
        },
      );
      return { id, ok: true };
    }
    if (!dish) return { id, ok: false, problem: 'not_found' };
    if (dish.changedAt > one.at) return { id, ok: false, problem: 'older' };
    const about = Object.keys(one).filter((key) => !['id', 'at', 'staff', 'itemId'].includes(key));
    if (one.itemId && about.length > 1 && !about.every((key) => /^name/.test(key))) {
      return { id, ok: false, problem: 'invalid' };
    }
    const taken = (name: string, but?: string) =>
      dish.sizes.some((s: any) => s.itemId !== but && s.name === name);
    if (one.itemId && one.deleted) {
      if (dish.sizes.length === 1) return { id, ok: false, problem: 'last_size' };
      dish.changedAt = one.at;
      dish.sizes = dish.sizes.filter((s: any) => s.itemId !== one.itemId);
      return { id, ok: true };
    }
    if (one.itemId && one.name !== undefined && taken(one.name, one.itemId)) {
      return { id, ok: false, problem: 'duplicate_name' };
    }
    if (one.addSize) {
      const { name, priceMinor, soldOut } = one.addSize;
      if (taken(name) || dish.sizes.some((s: any) => !s.name)) {
        return { id, ok: false, problem: 'duplicate_name' };
      }
      const itemId = `${dish.id}-${name}-${dunch.version}`;
      dish.sizes.push({ ...size(itemId, priceMinor, name), soldOut });
      dish.changedAt = one.at;
      return { id, ok: true, dishId: dish.id, itemIds: [itemId] };
    }
    dish.changedAt = one.at;
    if (one.category) {
      const { name } = one.category;
      const found = dunch.categories.find((each) => each.name === name);
      dish.categoryId = found?.id ?? `c-${name}`;
      if (!found) dunch.categories.push({ id: `c-${name}`, name, nameAr: '' });
      return { id, ok: true };
    }
    if (one.deleted) dunch.dishes = dunch.dishes.filter((each) => each !== dish);
    const { itemId, dishId, id: _id, at: _at, staff: _staff, ...fields } = one;
    Object.assign(itemId ? dish.sizes.find((s: any) => s.itemId === itemId) : dish, fields);
    return { id, ok: true };
  })();
  dunch.version += 1;
  dunch.answers.set(id, answer);
  return answer;
}

async function main() {
  const db = initTestDb();
  seedOwnerUser(db);
  const owner = db.prepare("SELECT id, name, email FROM users WHERE role = 'owner'").get() as any;
  const token = jwt.sign({ userId: owner.id, email: owner.email, role: 'owner' }, getJWTSecret());
  const set = db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  set.run('currency', 'SAR');
  set.run('country', 'SA');
  const pack = fs.readFileSync(
    path.join(__dirname, '../main/tax-packs/community-saudi-arabia.json'),
    'utf8',
  );
  db.prepare(
    `INSERT INTO country_packs (id, publisher, country, jurisdiction, active_version_id, status)
     VALUES ('sa', 'test', 'SA', 'SA', 'sa-1', 'active')`,
  ).run();
  db.prepare(
    `INSERT INTO country_pack_versions (id, pack_id, version, schema_version, manifest_json, pack_json, effective_from, min_flo_version, published_at)
     VALUES ('sa-1', 'sa', '1', 1, '{}', ?, '', '', '')`,
  ).run(pack);
  db.prepare('DELETE FROM products').run();
  db.prepare('DELETE FROM categories').run();

  const server = http.createServer((req: any, res: any) => {
    let text = '';
    req.on('data', (part: Buffer) => (text += part));
    req.on('end', () => {
      if (req.method === 'GET') {
        dunch.reads += 1;
        const { version: menuVersion, categories, dishes } = dunch;
        return res.end(JSON.stringify({ ok: true, menuVersion, categories, dishes }));
      }
      const { changes } = JSON.parse(text);
      dunch.sent.push(...changes);
      const results = changes.map(change);
      if (dunch.loseAnswer) return req.socket.destroy();
      res.end(JSON.stringify({ ok: true, results }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  process.env.DUNCH_POS_API = `http://127.0.0.1:${server.address().port}`;
  saveLink({
    key: 'k',
    till: { id: 't', name: 'POS', manager: null },
    store: { id: 's', slug: 's', name: 'S', currency: 'SAR' },
    connectedAt: '',
  });
  const plan = (state: string) =>
    savePlan({ state, reason: null, stopsAt: null, plan: 'max', payUrl: '', features: {} });
  plan('ok');

  const app = createApp({});
  app.use(
    '/api/products',
    menu.noteMenuChanges(() => {}),
    productRoutes,
  );
  const { baseUrl, server: till } = await startServer(app);
  const call = async (method: string, url: string, body?: object) => {
    await wait(5); // so that this change is later than what Dunch just answered
    const answer = await api(baseUrl, `/api/products${url}`, {
      method,
      body,
      headers: { Authorization: `Bearer ${token}` },
    });
    assert.ok(answer.status < 300, JSON.stringify(answer.data));
    await wait(5);
    return answer.data.product;
  };
  const product = (name: string) =>
    db.prepare('SELECT * FROM products WHERE name = ? AND deleted_at IS NULL').get(name) as any;
  const variants = (id: string) =>
    db
      .prepare(
        'SELECT name, price, is_active FROM product_variants WHERE product_id = ? ORDER BY sort_order, rowid',
      )
      .all(id) as any[];
  const dish = (name: string) => dunch.dishes.find((each) => each.name === name);
  /** Rounds until there is nothing more to do, as the loop does. */
  const rounds = async () => {
    menu.menuNews(dunch.version);
    for (let round = 0; round < 6; round += 1) {
      if ((await menu.syncMenu({ key: 'k' })) > 5000) return;
    }
    assert.fail('never comes to rest');
  };
  /** Once everything is agreed, nothing goes back and forth. */
  const quiet = async (about: string) => {
    const before = dunch.sent.length;
    menu.restartMenu();
    await rounds();
    await rounds();
    assert.deepEqual(dunch.sent.slice(before), [], about);
  };

  /** A change that didn't come through the product pages is found by looking at all of them. */
  const quietly = () => {
    menu.restartMenu();
    return rounds();
  };

  // The till has a few dishes of its own when it is connected
  await call('POST', '', { name: 'Old Special', price: 9 });
  await call('POST', '', { name: 'Shawarma', price: 7 });
  await call('POST', '', { name: 'Karak', price: 3 });
  const long = '2020-01-01T00:00:00.000Z';
  dunch.dishes = [
    { ...PLAIN, id: 'd1', categoryId: 'c-grill', name: 'Kebab', sizes: [size('i1', 2050)] },
    {
      ...PLAIN,
      id: 'd2',
      categoryId: 'c-grill',
      name: 'Mandi',
      sizes: [size('i2', 1800, 'Half'), size('i3', 3500, 'Full')],
    },
    { ...PLAIN, id: 'd3', categoryId: 'c-tea', name: 'karak', sizes: [size('i4', 200)] },
    { ...PLAIN, id: 'd4', categoryId: 'c-tea', name: 'No price', sizes: [size('i5', null)] },
    {
      ...PLAIN,
      id: 'd5',
      categoryId: 'c-tea',
      name: '',
      nameAr: 'شاورما',
      sizes: [size('i6', 600)],
    },
  ].map((each) => ({ ...each, name: each.name || each.nameAr, changedAt: long }));

  await rounds();
  assert.equal(dunch.reads, 0, 'waits until it knows whether the menu can be changed');
  menu.keepMenuWritable(true);
  await rounds();

  // Dunch's dishes are on the till, with tax, and with their sizes
  assert.equal(product('Kebab').price, 20.5);
  assert.ok(product('Kebab').tax_category_id, 'a new dish is taxed');
  const category = db
    .prepare('SELECT name FROM categories WHERE id = ?')
    .get(product('Kebab').category_id) as any;
  assert.equal(category.name, 'Grills');
  assert.equal(product('Mandi').price, 18, 'a dish with sizes starts at the lowest price');
  assert.deepEqual(
    variants(product('Mandi').id).map((each) => [each.name, each.price]),
    [
      ['Half', 18],
      ['Full', 35],
    ],
  );
  assert.equal(product('No price'), undefined, 'a dish without a price can not be sold here');
  // The same dish on both sides stays one dish, and the later change is kept
  assert.equal(product('Karak').price, 3);
  assert.equal(dunch.dishes.find((each) => each.id === 'd3').sizes[0].priceMinor, 300);
  // The till's own older dishes are in the dashboard, but not in the online store by themselves
  assert.equal(dish('Old Special').hidden, true);
  assert.equal(dunch.categories.at(-1)?.name, 'Other');
  assert.equal(product('Old Special').category_id, null, 'nothing changes here for that');
  await quiet('after the first time');

  // A new price at the till, with who did it
  const kebab = product('Kebab').id;
  await call('PUT', `/${kebab}`, { price: 22 });
  await rounds();
  assert.equal(dish('Kebab').sizes[0].priceMinor, 2200);
  assert.equal(dunch.sent.at(-1).staff, owner.name);
  // and in the dashboard
  const seen = menu.menuRevision();
  await wait(5);
  inDashboard('d1', { sizes: [size('i1', 2400)], description: 'With rice' });
  await rounds();
  assert.equal(product('Kebab').price, 24);
  assert.equal(product('Kebab').description, 'With rice');
  assert.notEqual(menu.menuRevision(), seen, 'open screens load the dishes again');
  await quiet('after a price from the dashboard');

  // Both changed it: the later one is kept, on both sides
  await call('PUT', `/${kebab}`, { price: 25 });
  inDashboard('d1', { sizes: [size('i1', 2600)] });
  await rounds();
  assert.equal(product('Kebab').price, 26);
  inDashboard('d1', { sizes: [size('i1', 2700)] });
  await call('PUT', `/${kebab}`, { price: 28 });
  await rounds();
  assert.equal(product('Kebab').price, 28);
  assert.equal(dish('Kebab').sizes[0].priceMinor, 2800);
  await quiet('after both changed it');

  // Names go to their own language
  await call('PUT', `/${kebab}`, { name: 'كباب' });
  await rounds();
  assert.equal(dunch.dishes.find((each) => each.id === 'd1').nameAr, 'كباب');
  assert.equal(dunch.dishes.find((each) => each.id === 'd1').name, 'Kebab');
  await quiet('after an Arabic name');
  assert.equal(product('كباب').id, kebab, 'the till keeps the name staff gave it');

  // Sold out, both ways
  const mandi = product('Mandi').id;
  const half = (db.prepare("SELECT id FROM product_variants WHERE name = 'Half'").get() as any).id;
  const listed = async (id: string) =>
    (
      await api(baseUrl, '/api/products?active=1', {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).data.products.find((each: any) => each.id === id);
  await call('POST', `/${mandi}/sold-out`, { variantId: half, soldOut: true });
  assert.deepEqual(
    (await listed(mandi)).variants.map((each: any) => each.sold_out),
    [true, false],
  );
  assert.equal((await listed(mandi)).sold_out, false, 'one size is left');
  await rounds();
  assert.equal(dunch.sent.at(-1).staff, owner.name, 'the owner sees who did it');
  assert.deepEqual(
    dish('Mandi').sizes.map((each: any) => each.soldOut),
    [true, false],
  );
  await wait(5);
  inDashboard('d2', { sizes: [size('i2', 1800, 'Half'), size('i3', 3500, 'Full')] });
  await rounds();
  assert.equal(db.prepare('SELECT 1 FROM sold_out').get(), undefined);
  await quiet('after sold out');

  // The whole dish at once is all its sizes
  await call('POST', `/${mandi}/sold-out`, { soldOut: true });
  assert.equal((await listed(mandi)).sold_out, true);
  await rounds();
  assert.ok(dish('Mandi').sizes.every((each: any) => each.soldOut));
  await call('POST', `/${mandi}/sold-out`, { soldOut: false });
  await rounds();
  assert.ok(dish('Mandi').sizes.every((each: any) => !each.soldOut));
  await quiet('after available again');

  // "Show in online store" in the product's form
  assert.equal((await listed(mandi)).available_online, true);
  await call('PUT', `/${mandi}`, { available_online: false });
  await rounds();
  assert.equal(dish('Mandi').hidden, true);
  assert.equal((await listed(mandi)).available_online, false);
  inDashboard('d2', { hidden: false });
  await rounds();
  assert.equal((await listed(mandi)).available_online, true);
  await quiet('after showing it again');
  menu.keepMenuWritable(false);
  assert.equal((await listed(mandi)).available_online, undefined, 'a Google Sheet menu');
  menu.keepMenuWritable(true);

  // A new dish at the till is in the store at once. A lost answer doesn't make two.
  await call('POST', '', {
    name: 'Falafel',
    price: 5,
    category_id: product('Mandi').category_id,
    has_variants: true,
    variants: [
      { name: 'Small', price: 5 },
      { name: 'Big', price: 8 },
    ],
  });
  db.prepare(
    "UPDATE settings SET value = '2020-01-01T00:00:00.000Z' WHERE key = 'dunch_menu_started'",
  ).run();
  dunch.loseAnswer = true;
  await assert.rejects(rounds());
  dunch.loseAnswer = false;
  await rounds();
  assert.equal(dunch.dishes.filter((each) => each.name === 'Falafel').length, 1);
  assert.equal(dish('Falafel').hidden, false);
  assert.equal(dish('Falafel').categoryId, 'c-grill');
  assert.deepEqual(
    dish('Falafel').sizes.map((each: any) => [each.name, each.priceMinor]),
    [
      ['Small', 500],
      ['Big', 800],
    ],
  );
  await quiet('after a new dish');

  // Without a paid plan the till changes its own prices, and sends them once it is paid
  plan('stopped');
  await call('PUT', `/${kebab}`, { price: 30 });
  const before = dunch.sent.length;
  await rounds();
  assert.equal(dunch.sent.length, before);
  plan('ok');
  await rounds();
  assert.equal(dunch.dishes.find((each) => each.id === 'd1').sizes[0].priceMinor, 3000);

  // Deleted at the till, then deleted in the dashboard
  await call('DELETE', `/${product('Falafel').id}`);
  await rounds();
  assert.equal(dish('Falafel'), undefined);
  dunch.dishes = dunch.dishes.filter((each) => each.id !== 'd2');
  dunch.version += 1;
  await rounds();
  assert.equal(product('Mandi'), undefined);
  await quiet('after deleting');

  // One size less, and one more
  await wait(5);
  inDashboard('d1', { sizes: [size('i1', 3000, 'Plate'), size('i9', 5000, 'Family')] });
  await rounds();
  assert.deepEqual(
    variants(kebab).map((each) => [each.name, each.price]),
    [
      ['Plate', 30],
      ['Family', 50],
    ],
  );
  await quiet('after new sizes');
  await wait(5);
  inDashboard('d1', { sizes: [size('i1', 3100, 'Plate')] });
  await rounds();
  assert.deepEqual(
    variants(kebab).map((each) => [each.price, each.is_active]),
    [
      [31, 1],
      [50, 0],
    ],
  );
  await quiet('after a size less');

  // The owner imports the menu again: other ids, the same dishes. Nothing is lost here.
  const count = () =>
    (db.prepare('SELECT COUNT(*) AS n FROM products WHERE deleted_at IS NULL').get() as any).n;
  const had = count();
  dunch.dishes = dunch.dishes.map((each) => ({ ...each, id: `new-${each.id}` }));
  dunch.version += 1;
  await rounds();
  assert.equal(count(), had);
  await quiet('after an import');
  // and an empty answer deletes nothing
  const all = dunch.dishes;
  dunch.dishes = [];
  dunch.version += 1;
  await rounds();
  assert.equal(count(), had);
  dunch.dishes = all;
  dunch.version += 1;
  await rounds();

  // A name Dunch has already is refused once, not again and again
  await call('POST', '', { name: 'Kebab', price: 1 });
  await call('POST', '', { name: 'Kebab', price: 2 });
  await rounds();
  await quiet('after a refused name');

  // Staff change the sizes at the till
  const kabsa = (await call('POST', '', { name: 'Kabsa', price: 20 })).id;
  await rounds();
  const kabsaId = dish('Kabsa').sizes[0].itemId;
  const online = () => dish('Kabsa').sizes.map((each: any) => [each.name, each.priceMinor]);
  const list = () =>
    db
      .prepare(
        'SELECT id, name, price, is_active FROM product_variants WHERE product_id = ? AND is_active = 1 ORDER BY sort_order',
      )
      .all(kabsa)
      .map((each: any) => ({ ...each, is_active: true })) as any[];
  const sizes = (variants: object[]) =>
    call('PUT', `/${kabsa}`, { has_variants: variants.length > 0, variants });
  await sizes([
    { name: 'Half', price: 21 },
    { name: 'Full', price: 40 },
  ]);
  await rounds();
  await rounds();
  assert.deepEqual(online(), [
    ['Half', 2100],
    ['Full', 4000],
  ]);
  assert.equal(dish('Kabsa').sizes[0].itemId, kabsaId, 'the one size it had goes on');
  await quiet('after one size became two');
  // renamed, with the names swapped
  let [first, second] = list();
  await sizes([
    { ...first, name: 'Full' },
    { ...second, name: 'Half' },
  ]);
  await rounds();
  assert.deepEqual(online(), [
    ['Full', 2100],
    ['Half', 4000],
  ]);
  await quiet('after two names were swapped');
  // renamed in the dashboard
  await wait(5);
  inDashboard(dish('Kabsa').id, {
    sizes: dish('Kabsa').sizes.map((each: any) =>
      each.name === 'Half' ? { ...each, name: 'Family' } : each,
    ),
  });
  await rounds();
  assert.deepEqual(
    list().map((each) => each.name),
    ['Full', 'Family'],
  );
  // one off and another added, at the same time
  [first, second] = list();
  await sizes([first, { name: 'Tray', price: 90 }]);
  await rounds();
  await rounds();
  assert.deepEqual(online(), [
    ['Full', 2100],
    ['Tray', 9000],
  ]);
  await quiet('after one off and one added');
  // the same size made again is the same size
  const before2 = dish('Kabsa').sizes[0].itemId;
  await sizes([{ name: 'Full', price: 22 }, list()[1]]);
  await rounds();
  assert.equal(dish('Kabsa').sizes[0].itemId, before2);
  assert.equal(dish('Kabsa').sizes[0].priceMinor, 2200);
  // and back to one
  await sizes([]);
  await call('PUT', `/${kabsa}`, { price: 25 });
  await rounds();
  await rounds();
  assert.deepEqual(online(), [['', 2500]]);
  assert.equal(product('Kabsa').price, 25);
  assert.deepEqual(list(), []);
  await quiet('after going back to one size');

  // Into a category Dunch doesn't have yet, and a category with a new name
  db.prepare("INSERT INTO categories (id, name) VALUES ('rice', 'Rice')").run();
  await call('PUT', `/${kabsa}`, { category_id: 'rice' });
  await rounds();
  const riceId = dish('Kabsa').categoryId;
  assert.equal(dunch.categories.find((each) => each.id === riceId)?.name, 'Rice');
  assert.equal(product('Kabsa').category_id, 'rice');
  const nameAt = (time: string) =>
    db
      .prepare("UPDATE categories SET name = 'Rice dishes', updated_at = ? WHERE id = 'rice'")
      .run(time);
  nameAt('2030-01-01 00:00:00');
  await quietly();
  assert.equal(dunch.categories.find((each) => each.id === riceId)?.name, 'Rice dishes');
  await quiet('after a new category name');
  dunch.categories.find((each) => each.id === riceId)!.name = 'Mandi and rice';
  dunch.version += 1;
  await rounds();
  assert.equal(
    (db.prepare("SELECT name FROM categories WHERE id = 'rice'").get() as any).name,
    'Mandi and rice',
  );

  // The menu is in a Google Sheet: the till follows it and sends nothing
  menu.keepMenuWritable(false);
  dunch.version = 0;
  await call('PUT', `/${kebab}`, { price: 40 });
  inDashboard('new-d1', { sizes: [size('i1', 3300, 'Plate')] });
  await rounds();
  await quiet('with a Google Sheet');
  assert.equal(product('كباب').price, 33);

  server.close();
  till.close();
  closeDatabase();
  console.log('Dunch POS menu: ok');
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
