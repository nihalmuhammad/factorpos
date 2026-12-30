/**
 * Dunch POS: connecting a till to a store, the first PINs, and a new owner PIN by scan or
 * with the master PIN. Dunch is a small server in this test.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/dunch-pos-connect.test.ts
 */
import assert from 'node:assert/strict';
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dunch-pos-connect-'));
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
    encryptString: (text: string) => Buffer.from(text, 'utf8').reverse(),
    decryptString: (bytes: Buffer) => Buffer.from(bytes).reverse().toString('utf8'),
  },
};
Module._load = function (request: string) {
  return request === 'electron' ? electron : originalLoad.apply(this, arguments as any);
};

const { initTestDb, closeDatabase } = require('./helpers/test-setup');
const { getDatabase } = require('../main/db');
const { setEditionForTests } = require('../main/edition');

const STORE = {
  id: 'store-1',
  slug: 'saffron',
  name: 'Saffron Kitchen',
  nameAr: null,
  currency: 'SAR',
  countryCode: 'SA',
  timezone: 'Asia/Riyadh',
  phone: '966500000000',
  address: '1 Test Street',
  vatNumber: null,
  dayEndsAt: '04:00',
};

/** What the owner did on their phone, and what the till asked. */
const dunch = { connected: false, approved: false, manager: null as string | null, down: false };
const asked: { path: string; key?: string }[] = [];

function answer(url: string, body: any) {
  const till = { id: 'till-1', name: 'Counter 1', manager: dunch.manager };
  const done = { ok: true, key: 'the-secret-key', tillId: 'till-1', till, store: STORE };
  switch (url) {
    case '/connect':
      return {
        ok: true,
        code: 'K7M4-Q2XP',
        secret: 'the-secret-key',
        url: 'https://dunch.app/c',
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        supportUrl: 'https://wa.me/966500000009',
      };
    case '/connect/finish':
      return dunch.connected ? done : { ok: true, waiting: true };
    case '/connect/code':
      return body.code === 'H3TX-8WLP' ? done : { ok: false, problem: 'code' };
    case '/owner-pin':
      return { ok: true, code: 'R6JD-4MNX', url: 'https://dunch.app/p', expiresAt: '' };
    case '/owner-pin/check':
      return { ok: true, approved: dunch.approved };
    default:
      return { ok: false, problem: 'not_found' };
  }
}

async function listen(server: any): Promise<string> {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${server.address().port}`;
}

async function main() {
  const fake = http.createServer((req: any, res: any) => {
    let text = '';
    req.on('data', (part: Buffer) => (text += part));
    req.on('end', () => {
      asked.push({ path: req.url, key: req.headers.authorization });
      res.writeHead(dunch.down ? 503 : 200, { 'content-type': 'application/json' });
      res.end(dunch.down ? 'down' : JSON.stringify(answer(req.url, JSON.parse(text || '{}'))));
    });
  });
  process.env.DUNCH_POS_API = await listen(fake);

  setEditionForTests('dunch');
  const express = require('express');
  const { registerRoutes } = require('../main/routes');
  const app = express();
  app.use(express.json());
  app.use(require('../main/server').requireAuth);
  registerRoutes(app);
  const server = http.createServer(app);
  const base = `${await listen(server)}/api/auth`;
  const call = async (url: string, body?: unknown) => {
    const response = await fetch(base + url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    assert.ok(!text.includes('the-secret-key'), `${url} never shows the key`);
    return { status: response.status, ...JSON.parse(text) };
  };
  const link = path.join(dir, 'dunch-link.enc');
  const reset = () => {
    closeDatabase();
    for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true });
    initTestDb();
    getDatabase().prepare('DELETE FROM users').run();
    Object.assign(dunch, { connected: false, approved: false, manager: null, down: false });
  };
  const signIn = (user_id: string, pin: string) => call('/pin-login', { user_id, pin });

  // The owner is at the shop
  initTestDb();
  reset();
  let status = await call('/dunch/status');
  assert.deepEqual([status.connected, status.needsSetup], [false, true]);
  const start = await call('/dunch/connect/start', {});
  assert.equal(start.code, 'K7M4-Q2XP');
  assert.match(start.qr, /^<svg/);
  assert.equal(start.supportUrl, 'https://wa.me/966500000009');
  assert.equal((await call('/dunch/connect/check', {})).waiting, true);
  assert.equal((await call('/dunch/first-pin', { pin: '1234' })).problem, 'not_connected');
  dunch.down = true;
  assert.equal((await call('/dunch/connect/check', {})).problem, 'offline');
  dunch.down = false;
  dunch.connected = true;
  assert.equal((await call('/dunch/connect/check', {})).connected, true);
  assert.ok(!fs.readFileSync(link, 'utf8').includes('the-secret-key'), 'the key is kept encrypted');
  assert.equal((await call('/dunch/connect/check', {})).connected, true, 'a lost answer is fine');
  status = await call('/dunch/status');
  assert.deepEqual([status.connected, status.till.name], [true, 'Counter 1']);

  assert.equal((await call('/dunch/first-pin', { pin: '12', masterPin: '9999' })).problem, 'pin');
  assert.equal((await call('/dunch/first-pin', { pin: '1234' })).problem, 'master_pin');
  assert.equal(
    (await call('/dunch/first-pin', { pin: '1234', masterPin: '1234' })).problem,
    'same_pins',
  );
  const first = await call('/dunch/first-pin', { pin: '1234', masterPin: '9876', language: 'en' });
  assert.equal(first.status, 200);
  assert.equal(first.user.role, 'owner');
  assert.equal(first.tenant.business_name, 'Saffron Kitchen');
  assert.equal(first.tenant.currency, 'SAR');
  assert.equal(first.tenant.business_day_start_time, '04:00');
  const me = await fetch(`${base}/me`, {
    headers: { authorization: `Bearer ${first.access_token}` },
  });
  assert.equal(me.status, 200, 'signed in right away');
  assert.equal((await signIn(first.user.id, '1234')).status, 200);
  assert.equal((await call('/dunch/first-pin', { pin: '4321' })).problem, 'in_use');
  assert.equal((await call('/dunch/connect/start', {})).problem, 'in_use');

  // The owner forgot the PIN and scans
  assert.equal((await call('/dunch/owner-pin/set', { pin: '5555' })).problem, 'expired');
  await call('/dunch/owner-pin/start', {});
  assert.equal(asked.at(-1)?.key, 'Bearer the-secret-key');
  assert.equal((await call('/dunch/owner-pin/check', {})).approved, false);
  assert.equal((await call('/dunch/owner-pin/set', { pin: '5555' })).problem, 'expired');
  dunch.approved = true;
  assert.equal((await call('/dunch/owner-pin/check', {})).approved, true);
  assert.equal((await call('/dunch/owner-pin/set', { pin: '5555' })).status, 200);
  assert.equal((await call('/dunch/owner-pin/set', { pin: '6666' })).problem, 'expired', 'once');
  assert.equal((await signIn(first.user.id, '1234')).status, 401);
  assert.equal((await signIn(first.user.id, '5555')).status, 200);
  const old = await fetch(`${base}/me`, {
    headers: { authorization: `Bearer ${first.access_token}` },
  });
  assert.equal(old.status, 401, 'earlier sessions end');

  // Without internet: the master PIN, which also lifts a "too many tries" lock
  dunch.down = true;
  assert.equal((await call('/dunch/owner-pin/start', {})).problem, 'offline');
  for (let i = 0; i < 6; i++) await signIn(first.user.id, '0000');
  assert.notEqual((await signIn(first.user.id, '5555')).status, 200, 'locked after wrong PINs');
  const master = (masterPin: string) => call('/dunch/owner-pin/master', { masterPin, pin: '7777' });
  assert.deepEqual(
    [(await master('0000')).problem, (await master('0000')).left],
    ['wrong_master_pin', 3],
  );
  assert.equal((await master('9876')).status, 200);
  assert.equal((await signIn(first.user.id, '7777')).status, 200);
  const waiting = getDatabase().prepare('SELECT queue, body FROM dunch_outbox').all();
  assert.equal(waiting.length, 1, 'the owner is told once Dunch can be reached');
  assert.equal(JSON.parse(waiting[0].body).type, 'owner.pin_reset');
  assert.ok(!waiting[0].body.includes('7777'), 'no PIN is sent');
  for (let i = 0; i < 4; i++) await master('0000');
  assert.equal((await master('0000')).problem, 'locked');
  assert.equal((await master('9876')).problem, 'locked', 'the right one too');
  const tries = getDatabase()
    .prepare("SELECT value FROM settings WHERE key = 'dunch_master_pin_tries'")
    .get();
  assert.equal(JSON.parse(tries.value).count, 5, 'a restart keeps the lock');

  // The ways in that Dunch POS doesn't have
  for (const url of ['/login', '/LOGIN/', '/recover-password', '/recover-password/cloud/request']) {
    assert.equal((await call(url, {})).problem, 'not_in_dunch_pos', url);
  }

  // The owner is away: a manager types a code, and the owner makes a PIN later
  reset();
  await call('/dunch/connect/start', {});
  assert.equal((await call('/dunch/connect/code', { code: 'WRONG' })).problem, 'code');
  dunch.manager = 'Fatima';
  assert.equal((await call('/dunch/connect/code', { code: 'H3TX-8WLP' })).connected, true);
  const manager = await call('/dunch/first-pin', { pin: '2468' });
  assert.deepEqual([manager.user.name, manager.user.role], ['Fatima', 'manager']);
  assert.ok(manager.tenant.permission_ids.includes('staff.operational.manage'), 'can add staff');
  status = await call('/dunch/status');
  assert.ok(status.ownerWithoutPin, 'the owner still has to make a PIN');
  assert.equal(status.masterPinSet, false);
  assert.equal((await master('9876')).problem, 'no_master_pin');
  dunch.approved = true;
  await call('/dunch/owner-pin/start', {});
  await call('/dunch/owner-pin/check', {});
  assert.equal((await call('/dunch/owner-pin/set', { pin: '1357' })).problem, 'master_pin');
  const owner = await call('/dunch/owner-pin/set', { pin: '1357', masterPin: '9876' });
  assert.equal(owner.user.role, 'owner');
  assert.equal((await call('/dunch/status')).ownerWithoutPin, null);

  // Staff have a name and a PIN, no email; a manager can give a new PIN, but not to the owner
  const staff = async (method: string, url: string, body: unknown, token: string) => {
    const response = await fetch(base.replace('/auth', '/staff') + url, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  };
  const byManager = (await signIn(manager.user.id, '2468')).access_token;
  const ahmed = { name: 'Ahmed', role: 'cashier' };
  assert.equal((await staff('POST', '/', ahmed, byManager)).problem, 'pin', 'a PIN is needed');
  const added = await staff('POST', '/', { ...ahmed, pin: '1111' }, byManager);
  assert.equal(added.status, 201, JSON.stringify(added));
  assert.equal((await staff('PUT', `/${added.staff.id}`, { pin: '3333' }, byManager)).status, 200);
  assert.equal((await signIn(added.staff.id, '3333')).status, 200);
  assert.equal((await staff('PUT', `/${owner.user.id}`, { pin: '3333' }, byManager)).status, 403);

  // The owner disconnected this till in the dashboard and connects it again
  const { setDisconnected } = require('../dunch/pos/server/plan');
  const again = async (url: string, token?: string) => {
    const response = await fetch(base.replace('/auth', '/dunch') + url, {
      method: url === '/state' ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: url === '/state' ? undefined : '{}',
    });
    return { status: response.status, ...(await response.json()) };
  };
  const ownerToken = (await signIn(owner.user.id, '1357')).access_token;
  setDisconnected(true);
  assert.equal((await again('/state', byManager)).connected, false);
  assert.equal((await again('/connect/start', 'none')).status, 401);
  assert.equal((await again('/connect/start', byManager)).status, 403, 'only the owner');
  assert.equal((await call('/dunch/connect/start', {})).problem, 'in_use', 'not before signing in');
  assert.equal((await again('/connect/start', ownerToken)).code, 'K7M4-Q2XP');
  dunch.connected = true;
  STORE.id = 'store-2';
  const other = await again('/connect/check', ownerToken);
  assert.equal(other.problem, 'other_store', 'this till belongs to one store');
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(asked.at(-1)?.path, '/disconnect', 'and the new key is given back');
  STORE.id = 'store-1';
  await again('/connect/start', ownerToken);
  assert.equal((await again('/connect/check', ownerToken)).connected, true);
  assert.equal((await again('/state', byManager)).connected, true);

  // What the bar on top says, and who may pay
  const { savePlan } = require('../dunch/pos/server/plan');
  const notice = async (token: string) => {
    const response = await fetch(base.replace('/auth', '/dunch') + '/orders', {
      headers: { authorization: `Bearer ${token}` },
    });
    return ((await response.json()) as any).notice;
  };
  const plan = { reason: null, stopsAt: null, plan: 'max', payUrl: 'https://pay', features: {} };
  savePlan({ ...plan, state: 'ok' });
  assert.equal(await notice(ownerToken), null);
  savePlan({ ...plan, state: 'reminder', reason: 'unpaid', stopsAt: '2027-01-06T09:00:00.000Z' });
  assert.deepEqual(await notice(ownerToken), {
    what: 'reminder',
    payBy: '2027-01-06T09:00:00.000Z',
    payUrl: 'https://pay',
  });
  assert.equal((await notice(byManager)).payUrl, null, 'only the owner pays');
  savePlan({ ...plan, state: 'stopped', reason: 'unpaid' });
  assert.equal((await notice(byManager)).what, 'stopped');
  setDisconnected(true);
  assert.equal((await notice(ownerToken)).what, 'disconnected');
  setDisconnected(false);

  // The shop apps have none of this
  setEditionForTests('zatca');
  const shop = express();
  shop.use(express.json());
  registerRoutes(shop);
  const shopServer = http.createServer(shop);
  const shopBase = await listen(shopServer);
  assert.equal((await fetch(`${shopBase}/api/auth/dunch/status`)).status, 404);
  const login = await fetch(`${shopBase}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.notEqual(login.status, 404, 'passwords still work there');

  for (const each of [server, shopServer, fake]) each.close();
  closeDatabase();
  console.log('Dunch POS connect: all checks passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
