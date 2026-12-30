// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Before anyone signs in: connecting this till to a Dunch store, the first PINs, and a new
 * PIN for an owner who forgot it. Mounted at /api/auth/dunch, for the POS computer only.
 * The key and the connecting secret stay in this process; the screens never see them.
 */
import { Router, type NextFunction, type Request, type Response } from 'express';
import { app } from 'electron';
import QRCode from 'qrcode';
import { asyncHandler } from '../../../main/middleware/async-handler';
import {
  authRateLimit,
  requireRole,
  withPinVerificationLock,
} from '../../../main/middleware/security';
import {
  buildLocalTenant,
  requireLocalSetup,
  signFreshSessionToken,
  upsertSettings,
} from '../../../main/routes/auth';
import { getDatabase, getSettingValue } from '../../../main/db';
import { requirePermission } from '../../../main/services/authorization';
import {
  isMasterPinAvailable,
  isMasterPinSet,
  setMasterPin,
  verifyMasterPin,
} from '../../../main/services/master-pin';
import {
  createFirstUsers,
  findOwner,
  setOwnerPin,
  standInEmail,
  storeProblem,
  unknownPassword,
  userCount,
} from './accounts';
import type { PosUser } from './accounts';
import { callDunch, DunchDisconnected, DunchUnreachable, type DunchAnswer } from './client';
import { canKeepLink, readLink, saveLink, type DunchLink } from './link';
import { acceptOrder, linkDish, orderOf, rejectOrder, rowOf, type Outcome } from './orders';
import { menuRevision, noteMenuChanges } from './menu';
import { deliveryMethodId } from './delivery-payment';
import { chooseDriver, listDrivers, reconcile, reconciliation } from './drivers';
import { queueAction } from './outbox';
import {
  acceptTableOrder,
  chooseTable,
  printed,
  shownOrders,
  tablesToChoose,
  toPrint,
  waitingOrders,
} from './tables';
import { currentPlan, disconnectedAt } from './plan';
import { currentNews, restartSync, syncState, wakeSync } from './sync';
import { isTestBuild, TEST_STORE } from './test-build';

const router = Router();
const POLL_LIMIT = { max: 600 }; // the screens ask every 3 seconds

const problem = (res: Response, status: number, code: string, more: object = {}) =>
  res.status(status).json({ ok: false, problem: code, error: code, ...more });

router.use((req: Request, res: Response, next: NextFunction) => {
  if (requireLocalSetup(req, res)) next();
});

const LANGUAGE = /^[a-z]{2}(-[A-Za-z]{2,4})?$/;
const isValidPin = (pin: unknown): pin is string =>
  typeof pin === 'string' && /^\d{4,6}$/.test(pin);
const isMasterPin = (pin: unknown): pin is string => typeof pin === 'string' && /^\d{4}$/.test(pin);

const qr = (url: string) => QRCode.toString(url, { type: 'svg', margin: 0 });

function session(user: PosUser) {
  const tenant = buildLocalTenant(getDatabase(), user.id, user.role);
  const { pin_hash, ...shown } = user;
  return {
    ok: true,
    access_token: signFreshSessionToken(user),
    user: { ...shown, has_pin: Boolean(pin_hash), category_ids: [] },
    tenant,
    tenants: [tenant],
  };
}

// ── Where this till stands ──────────────────────────────────────────────────

router.get('/status', authRateLimit(POLL_LIMIT), (_req, res) => {
  const link = readLink();
  const owner = findOwner();
  res.json({
    ok: true,
    connected: Boolean(link),
    needsSetup: userCount() === 0,
    till: link && { name: link.till.name, manager: link.till.manager },
    store: link && { name: link.store.name, nameAr: link.store.nameAr ?? null },
    ownerWithoutPin: owner && !owner.pin_hash ? { id: owner.id, name: owner.name } : null,
    masterPinSet: isMasterPinSet(),
    testBuild: isTestBuild(),
    waitingOrders: waitingOrders(),
  });
});

// ── Connecting ──────────────────────────────────────────────────────────────

let connecting: { secret: string } | null = null;

function finishConnecting(res: Response, answer: DunchAnswer) {
  if (!answer.ok) return problem(res, 409, answer.problem || 'failed');
  if (answer.waiting) return res.json({ ok: true, waiting: true });
  const link = {
    key: answer.key,
    till: {
      id: answer.till?.id ?? answer.tillId,
      name: answer.till?.name ?? 'POS',
      manager: answer.till?.manager ?? null,
    },
    store: answer.store,
    connectedAt: new Date().toISOString(),
  };
  const wrong = storeProblem(link);
  if (wrong) return problem(res, 409, 'store', { detail: wrong });
  // Connected again: this till's menu and sales belong to one store.
  if (userCount() > 0 && knownStoreId() !== null && knownStoreId() !== link.store.id) {
    connecting = null;
    void callDunch('/disconnect', { key: link.key, body: {} }).catch(() => {}); // not used
    return problem(res, 409, 'other_store', { store: link.store.name });
  }
  saveLink(link);
  upsertSettings(getDatabase(), { [STORE_ID]: link.store.id });
  connecting = null;
  restartSync();
  return res.json({ ok: true, connected: true });
}

const STORE_ID = 'dunch_store_id';
const knownStoreId = () => readLink()?.store.id ?? (getSettingValue(STORE_ID) || null);
const isConnected = () => readLink() !== null && disconnectedAt() === null;

/**
 * A new till connects before anyone signs in. One that is in use connects again from
 * /api/dunch, where only a signed-in owner gets in.
 */
function mayConnect(req: Request, res: Response): boolean {
  const byOwner = (req as any).user?.role === 'owner';
  if (userCount() > 0 && !byOwner) problem(res, 403, 'in_use');
  else if (!canKeepLink()) problem(res, 503, 'no_safe_storage');
  else return true;
  return false;
}

const connectRoutes = Router();

connectRoutes.post(
  '/connect/start',
  authRateLimit(POLL_LIMIT),
  asyncHandler(async (req, res) => {
    if (!mayConnect(req, res)) return;
    const answer = await callDunch('/connect', {
      body: { tillName: 'POS', version: app.getVersion() },
    });
    if (!answer.ok) return problem(res, 409, answer.problem || 'failed');
    connecting = { secret: answer.secret };
    res.json({
      ok: true,
      code: answer.code,
      qr: await qr(answer.url),
      expiresAt: answer.expiresAt,
      supportUrl: answer.supportUrl ?? null,
    });
  }),
);

connectRoutes.post(
  '/connect/check',
  authRateLimit(POLL_LIMIT),
  asyncHandler(async (req, res) => {
    if (isConnected()) return res.json({ ok: true, connected: true });
    if (!mayConnect(req, res)) return;
    if (!connecting) return problem(res, 409, 'expired');
    finishConnecting(
      res,
      await callDunch('/connect/finish', { body: { secret: connecting.secret } }),
    );
  }),
);

connectRoutes.post(
  '/connect/code',
  authRateLimit({ max: 30 }),
  asyncHandler(async (req, res) => {
    if (!mayConnect(req, res)) return;
    const code = String(req.body?.code ?? '').trim();
    if (!code || code.length > 40) return problem(res, 400, 'code');
    if (!connecting) return problem(res, 409, 'expired');
    finishConnecting(
      res,
      await callDunch('/connect/code', { body: { secret: connecting.secret, code } }),
    );
  }),
);

router.use(connectRoutes);

/** The first PINs, right after connecting. Signs that person in. */
router.post('/first-pin', authRateLimit(), (req, res) => {
  const { pin, masterPin, language, withoutDunch } = req.body ?? {};
  const link = readLink() ?? (withoutDunch === true && isTestBuild() ? TEST_STORE : null);
  if (!link) return problem(res, 409, 'not_connected');
  if (userCount() > 0) return problem(res, 403, 'in_use');
  if (!isValidPin(pin)) return problem(res, 400, 'pin');
  if (!link.till.manager) {
    if (!isMasterPinAvailable()) return problem(res, 503, 'no_safe_storage');
    if (!isMasterPin(masterPin)) return problem(res, 400, 'master_pin');
    if (masterPin === pin) return problem(res, 400, 'same_pins');
    setMasterPin(masterPin); // first, so a storage error leaves the setup to be tried again
  }
  const wanted = typeof language === 'string' && LANGUAGE.test(language) ? language : undefined;
  res.json(session(createFirstUsers(link, pin, wanted)));
});

// ── A new PIN for the owner ─────────────────────────────────────────────────

let ownerPin: { code: string; approvedUntil: number } | null = null;

const ownerApproved = () => ownerPin !== null && ownerPin.approvedUntil > Date.now();

router.post(
  '/owner-pin/start',
  authRateLimit(POLL_LIMIT),
  asyncHandler(async (_req, res) => {
    const link = readLink();
    if (!link) return problem(res, 409, 'not_connected');
    const answer = await callDunch('/owner-pin', { key: link.key, body: {} });
    if (!answer.ok) return problem(res, 409, answer.problem || 'failed');
    ownerPin = { code: answer.code, approvedUntil: 0 };
    res.json({
      ok: true,
      code: answer.code,
      qr: await qr(answer.url),
      expiresAt: answer.expiresAt,
    });
  }),
);

router.post(
  '/owner-pin/check',
  authRateLimit(POLL_LIMIT),
  asyncHandler(async (_req, res) => {
    const link = readLink();
    const asked = ownerPin;
    if (!link || !asked) return problem(res, 409, 'expired');
    const answer = await callDunch('/owner-pin/check', {
      key: link.key,
      body: { code: asked.code },
    });
    if (!answer.ok) return problem(res, 409, answer.problem || 'failed');
    if (answer.approved && ownerPin === asked) asked.approvedUntil = Date.now() + 5 * 60_000;
    res.json({ ok: true, approved: answer.approved === true, masterPinSet: isMasterPinSet() });
  }),
);

/** After the owner approved it on their phone. Also makes the master PIN if there is none. */
router.post('/owner-pin/set', authRateLimit(), (req, res) => {
  const owner = findOwner();
  if (!owner) return problem(res, 409, 'no_owner');
  if (!ownerApproved()) return problem(res, 409, 'expired');
  const { pin, masterPin } = req.body ?? {};
  if (!isValidPin(pin)) return problem(res, 400, 'pin');
  if (masterPin !== undefined || !isMasterPinSet()) {
    if (!isMasterPinAvailable()) return problem(res, 503, 'no_safe_storage');
    if (!isMasterPin(masterPin)) return problem(res, 400, 'master_pin');
    if (masterPin === pin) return problem(res, 400, 'same_pins');
    setMasterPin(masterPin);
    clearMasterTries();
  }
  ownerPin = null; // once
  res.json(session(setOwnerPin(owner, pin, 'Dunch', req.ip || '127.0.0.1')));
});

// Without internet: the master PIN. Five wrong tries lock it for 15 minutes; the count is in
// the database, so restarting the app doesn't give five more.
const MASTER_TRIES = 'dunch_master_pin_tries';
const MAX_TRIES = 5;
const LOCK_MS = 15 * 60_000;

function masterTries(): { count: number; until: number } {
  try {
    const { count, until } = JSON.parse(getSettingValue(MASTER_TRIES) || '');
    if (Number.isInteger(count) && Number.isFinite(until) && until > Date.now()) {
      return { count, until: Math.min(until, Date.now() + LOCK_MS) }; // the clock went back
    }
  } catch {
    // none yet
  }
  return { count: 0, until: 0 };
}

const clearMasterTries = () => upsertSettings(getDatabase(), { [MASTER_TRIES]: '' });

router.post(
  '/owner-pin/master',
  authRateLimit(),
  asyncHandler(async (req, res) => {
    await withPinVerificationLock('dunch-master-pin', async () => {
      const owner = findOwner();
      if (!owner) return problem(res, 409, 'no_owner');
      if (!isMasterPinSet()) return problem(res, 409, 'no_master_pin');
      const { masterPin, pin } = req.body ?? {};
      if (!isValidPin(pin)) return problem(res, 400, 'pin');
      const tries = masterTries();
      const locked = () =>
        problem(res, 429, 'locked', { minutes: Math.ceil((tries.until - Date.now()) / 60_000) });
      if (tries.count >= MAX_TRIES) return locked();
      if (!isMasterPin(masterPin) || !verifyMasterPin(masterPin)) {
        tries.count += 1;
        tries.until = Date.now() + LOCK_MS;
        upsertSettings(getDatabase(), { [MASTER_TRIES]: JSON.stringify(tries) });
        if (tries.count >= MAX_TRIES) return locked();
        return problem(res, 403, 'wrong_master_pin', { left: MAX_TRIES - tries.count });
      }
      if (masterPin === pin) return problem(res, 400, 'same_pins');
      const user = setOwnerPin(owner, pin, 'Master PIN', req.ip || '127.0.0.1');
      clearMasterTries();
      if (readLink()) {
        queueAction('owner.pin_reset', ''); // the owner sees it in the dashboard
        wakeSync();
      }
      return res.json(session(user));
    });
  }),
);

function dunchErrors(error: unknown, _req: Request, res: Response, next: NextFunction) {
  if (error instanceof DunchUnreachable) {
    return problem(res, 503, error.status === 429 ? 'busy' : 'offline');
  }
  if (error instanceof DunchDisconnected) return problem(res, 409, 'disconnected');
  next(error);
}
router.use(dunchErrors);

// ── For people who are signed in: /api/dunch ───────────────────────────────

export { driverAtPlacing } from './drivers';
export { guardBills, guardMethods, guardRefunds } from './delivery-payment';

export const signedInRoutes = Router();

signedInRoutes.get('/state', (_req, res) => {
  const link = readLink();
  res.json({
    ok: true,
    ...syncState(),
    connected: isConnected(),
    linked: Boolean(link),
    plan: currentPlan(),
    till: link && { name: link.till.name },
    store: link && { name: link.store.name },
  });
});

/** What the bar on top of the screens says. Without a store there is nothing to say. */
function notice(req: Request) {
  if (!readLink()) return null;
  const { state, stopsAt, payUrl } = currentPlan();
  const what = disconnectedAt() ? 'disconnected' : state;
  if (what === 'ok') return null;
  const pays = (req as any).user?.role === 'owner' && what !== 'disconnected';
  return { what, payBy: stopsAt, payUrl: pays ? payUrl : null };
}

/** The customers staff already wrote to; Dunch lists each for 2 hours. */
const TOLD = 'dunch_told';
const toldIds = (): string[] => JSON.parse(getSettingValue(TOLD) || '[]');

signedInRoutes.use('/orders', requirePermission('orders.create'));

signedInRoutes.post('/orders/told/:id', (req, res) => {
  const ids = [...new Set([...toldIds(), String(req.params.id)])].slice(-200);
  upsertSettings(getDatabase(), { [TOLD]: JSON.stringify(ids) });
  res.json({ ok: true });
});

/** `from` and `to`: the days to show, as times. What is still open always comes along. */
signedInRoutes.get('/orders', (req, res) => {
  const time = (value: unknown, standard: number) =>
    new Date(Date.parse(String(value)) || standard).toISOString().slice(0, 19).replace('T', ' ');
  const day = 24 * 3600_000;
  const told = toldIds();
  const orders = shownOrders(
    time(req.query.from, Date.now() - day),
    time(req.query.to, Date.now() + day),
  );
  res.json({
    ok: true,
    orders,
    whatsapp: currentNews().whatsapp,
    untold: currentNews().untold.filter((each) => !told.includes(each.id)),
    notice: notice(req),
    tables: tablesToChoose(),
    toPrint: toPrint(),
    menu: menuRevision(),
  });
});

const staffName = (req: Request) =>
  (
    getDatabase()
      .prepare('SELECT name FROM users WHERE id = ?')
      .get((req as any).user.userId) as { name: string } | undefined
  )?.name ?? '';

/** A WhatsApp order goes to the cart; one from a table straight to the kitchen. */
const accept = (reference: string, req: Request): Promise<Outcome> => {
  const row = rowOf(reference);
  return row && orderOf(row).kind === 'table'
    ? acceptTableOrder(reference, staffName(req), (req as any).user.userId)
    : acceptOrder(reference, staffName(req));
};

const answerWith = (res: Response, outcome: Outcome) => {
  res.status(outcome.ok ? 200 : 409).json(outcome);
  wakeSync();
};

signedInRoutes.post(
  '/orders/:reference/accept',
  asyncHandler(async (req, res) =>
    answerWith(res, await accept(String(req.params.reference), req)),
  ),
);

signedInRoutes.post(
  '/orders/:reference/reject',
  asyncHandler(async (req, res) => {
    const reason = String(req.body?.reason ?? '').trim();
    if (!reason || reason.length > 200) return void problem(res, 400, 'reason');
    answerWith(res, await rejectOrder(String(req.params.reference), staffName(req), reason));
  }),
);

/** Which dish of this till a dish of the store is. */
signedInRoutes.post('/orders/dishes', (req, res) => {
  const { itemId, productId, variantId } = req.body ?? {};
  const right = typeof itemId === 'string' && itemId && typeof productId === 'string';
  if (!right || !linkDish(itemId, { productId, variantId: variantId ?? null })) {
    return void problem(res, 400, 'dish');
  }
  res.json({ ok: true });
});

/** Which table of this till the order is for. */
signedInRoutes.post('/orders/:reference/table', (req, res) => {
  if (!chooseTable(String(req.params.reference), String(req.body?.tillTableId))) {
    return void problem(res, 400, 'table');
  }
  res.json({ ok: true });
});

/** Kitchen tickets that the server couldn't print itself; the screen does it. */
signedInRoutes.post('/orders/:reference/printed', (req, res) => {
  printed(String(req.params.reference));
  res.json({ ok: true });
});
signedInRoutes.use('/orders', dunchErrors);

// ── Drivers ─────────────────────────────────────────────────────────────────

signedInRoutes.get('/drivers', requirePermission('orders.create'), (_req, res) => {
  res.json({ ok: true, drivers: listDrivers(), deliveryPaymentId: deliveryMethodId() });
});

/** The driver of an order that is placed already. */
signedInRoutes.post('/deliveries/:orderId', requirePermission('orders.create'), (req, res) => {
  const driverId = req.body?.driverId ?? null;
  if (driverId !== null && typeof driverId !== 'string') return void problem(res, 400, 'driver');
  const why = chooseDriver(Number(req.params.orderId), driverId);
  if (why) return void problem(res, 409, why);
  res.json({ ok: true });
  wakeSync();
});

signedInRoutes.use('/reconciliation', requirePermission('payments.take'));
signedInRoutes.get('/reconciliation', (_req, res) => {
  res.json({ ok: true, ...reconciliation() });
});
signedInRoutes.post('/reconciliation', (req, res) => {
  const { driverId, expectedMinor, cashMinor, cardMinor } = req.body ?? {};
  const reason = String(req.body?.reason ?? '').trim();
  const amounts = [expectedMinor, cashMinor, cardMinor];
  const right = amounts.every((each) => Number.isSafeInteger(each) && each >= 0);
  if (!right || typeof driverId !== 'string' || reason.length > 200) {
    return void problem(res, 400, 'invalid');
  }
  try {
    const input = { driverId, expectedMinor, cashMinor, cardMinor, reason };
    const outcome = reconcile(input, (req as any).user.userId);
    if (!outcome.ok) return void problem(res, 409, outcome.problem!);
    res.json({ ok: true });
    wakeSync();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'cash_session_required' && code !== 'day_closed') throw error;
    problem(res, 409, code);
  }
});

signedInRoutes.use(requireRole('owner'), (req, res, next) => {
  if (requireLocalSetup(req, res)) next();
});
signedInRoutes.use(connectRoutes);
signedInRoutes.use(dunchErrors);

/**
 * FactorPOS's own ways in that Dunch POS doesn't have: passwords, email recovery and a setup
 * without a store. Closed here too, not only hidden, so they can't get round the PIN locks.
 */
const CLOSED =
  /^\/(login|register|password\/change|recover-password(\/.*)?|setup\/(initialize|seed))\/?$/i;

export function pinOnlySignIn(req: Request, res: Response, next: NextFunction): void {
  if (!CLOSED.test(req.path)) next();
  else problem(res, 404, 'not_in_dunch_pos');
}

/** Staff have a name, a role and a PIN here; FactorPOS's email and password get stand-ins. */
export function pinOnlyStaff(req: Request, res: Response, next: NextFunction): void {
  if (req.body && (req.method === 'POST' || req.method === 'PUT')) {
    delete req.body.email;
    delete req.body.password;
  }
  if (req.method === 'POST' && req.path === '/') {
    if (!isValidPin(req.body?.pin)) return void problem(res, 400, 'pin');
    Object.assign(req.body, { email: standInEmail(), password: unknownPassword() });
  }
  next();
}

export { placeAtAgreedPrices } from './orders';
export const noteMenu = noteMenuChanges(wakeSync);
export default router;
