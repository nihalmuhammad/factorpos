// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Drivers: who takes which delivery, and the money they bring back. The list of drivers comes
 * from the dashboard. Like the bills, deliveries are looked at after the fact, so nothing in the
 * till's billing code knows about them.
 */
import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { getDatabase, now, parseDbTimestamp, tenantBusinessDayStartTime } from '../../../main/db';
import { getCurrencyMinorUnitFactor } from '../../../main/countries';
import {
  insertCashDrawerMovement,
  tenantTimezone,
} from '../../../main/services/cash-drawer-movements';
import { getTenantCurrency } from '../../../main/services/refund';
import {
  getOpenSession,
  NO_CASH_SESSION_ID,
  requireOpenSessionForCash,
} from '../../../main/services/shift-session-gate';
import { businessDateForInstant } from '../../../shared/business-date';
import { isTerminalItemStatus } from '../../../shared/order-item-status';
import { isDeliveryPayment } from './delivery-payment';
import { orderOf, update, type Row } from './orders';
import { queueAction } from './outbox';
import { currentPlan } from './plan';

interface Driver {
  id: string;
  name: string;
  active: number;
  app: number;
}
/** What Dunch says about a delivery (pos-connection.md, DeliveryState). */
interface News {
  id: string;
  openedAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  failedAt: string | null;
  paid: 'cash' | 'card' | null;
  lateToOpen: boolean;
}
interface Delivery {
  id: string;
  order_id: number;
  driver_id: string | null;
  /** open, returned (no money expected), or reconciled */
  state: string;
  /** The last thing Dunch was told, to see what is new. Null: it isn't on a driver's list. */
  told: string | null;
  given_at: string | null;
  news: string | null;
  details_closed: number;
  reconciliation_id: string | null;
}

// ── The list of drivers ─────────────────────────────────────────────────────

export function keepDrivers(drivers: any[], deliveries: News[]): void {
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('UPDATE dunch_drivers SET active = 0').run();
    const keep = db.prepare(
      `INSERT INTO dunch_drivers (id, name, active, app) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, active = excluded.active, app = excluded.app`,
    );
    for (const each of drivers) keep.run(each.id, each.name, each.active ? 1 : 0, each.app ? 1 : 0);
    const note = db.prepare('UPDATE dunch_deliveries SET news = ? WHERE id = ?');
    for (const each of deliveries) note.run(JSON.stringify(each), each.id);
  })();
}

const newsOf = (delivery: Delivery): News | null => delivery.news && JSON.parse(delivery.news);

/** For "Choose driver": who is there, and how many orders each has on the way. */
export function listDrivers() {
  const db = getDatabase();
  const drivers = db
    .prepare('SELECT * FROM dunch_drivers WHERE active = 1 ORDER BY name')
    .all() as Driver[];
  const open = openDeliveries();
  return drivers.map((driver) => ({
    id: driver.id,
    name: driver.name,
    onTheWay: open.filter((each) => {
      const news = newsOf(each);
      return each.driver_id === driver.id && !news?.deliveredAt && !news?.failedAt;
    }).length,
  }));
}

const openDeliveries = () =>
  getDatabase()
    .prepare("SELECT * FROM dunch_deliveries WHERE state = 'open' ORDER BY rowid")
    .all() as Delivery[];
const deliveryOf = (orderId: number) =>
  getDatabase().prepare('SELECT * FROM dunch_deliveries WHERE order_id = ?').get(orderId) as
    | Delivery
    | undefined;

export const driverOf = (orderId: number) => deliveryOf(orderId)?.driver_id ?? null;

/** Null: later, or nobody after all. */
export function chooseDriver(orderId: number, driverId: string | null): string | null {
  const db = getDatabase();
  const order = db.prepare('SELECT type FROM orders WHERE id = ?').get(orderId) as
    | { type: string }
    | undefined;
  if (order?.type !== 'delivery') return 'not_found';
  const driver =
    driverId && db.prepare('SELECT 1 FROM dunch_drivers WHERE id = ? AND active = 1').get(driverId);
  if (driverId && !driver) return 'driver';
  const known = deliveryOf(orderId);
  if (known && known.state !== 'open') return known.state;
  if (known && known.driver_id !== driverId && newsOf(known)?.deliveredAt) return 'delivered';
  db.prepare(
    `INSERT INTO dunch_deliveries (id, order_id, driver_id, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(order_id) DO UPDATE SET driver_id = excluded.driver_id`,
  ).run(randomUUID(), orderId, driverId, now());
  // Another try, also with the same driver: Dunch has to be told again.
  if (known && driverId && newsOf(known)?.failedAt) change(known.id, { news: null, told: 'again' });
  return null;
}

/** In front of the till's "create order": the driver that was chosen in the cart. */
export function driverAtPlacing(req: Request, res: Response, next: NextFunction): void {
  const driverId = req.body?.dunch_driver_id;
  if (req.method === 'POST' && req.path === '/' && typeof driverId === 'string') {
    const before = res.locals.orderPlaced;
    res.locals.orderPlaced = (orderId: number) => {
      before?.(orderId);
      // A driver who left in the meantime is no reason to refuse the order.
      chooseDriver(orderId, driverId);
    };
  }
  next();
}

// ── What a delivery is worth ────────────────────────────────────────────────

const minorFactor = () => getCurrencyMinorUnitFactor(getTenantCurrency(getDatabase()));

/** What the driver has to bring for an order: its "Delivery" payments, less what was given back. */
function moneyOf(orderId: number) {
  const db = getDatabase();
  const factor = minorFactor();
  const bills = db
    .prepare('SELECT * FROM bills WHERE order_id = ? ORDER BY id')
    .all(orderId) as any[];
  const billed = bills.filter((bill) =>
    ['paid', 'partially_refunded', 'refunded'].includes(bill.payment_status),
  );
  let paid = 0;
  let back = 0;
  for (const bill of billed) {
    const lines = [JSON.parse(bill.payment_details || '[]')].flat().filter(isDeliveryPayment);
    paid += lines.reduce((sum, line) => sum + Math.round(Number(line.amount || 0) * factor), 0);
    const refunds = db.prepare('SELECT * FROM refunds WHERE bill_id = ?').all(bill.id) as any[];
    for (const refund of refunds) if (isDeliveryPayment(refund)) back += refund.amount_cents;
  }
  return {
    billed: billed.length > 0 && billed.length === bills.length,
    refunded: billed.length > 0 && billed.every((bill) => bill.payment_status === 'refunded'),
    number: billed.map((bill) => bill.bill_number).join(', '),
    at: billed.at(-1)?.paid_at ?? null,
    paidMinor: paid,
    dueMinor: Math.max(0, paid - back),
  };
}

// ── Telling Dunch ───────────────────────────────────────────────────────────

const staffOf = (userId: unknown) =>
  (
    getDatabase().prepare('SELECT name FROM users WHERE id = ?').get(userId) as
      | { name: string }
      | undefined
  )?.name ?? '';

/** What the driver's list shows. The same till order always gives the same words. */
function giveFields(delivery: Delivery, order: any, reference: string | null) {
  const db = getDatabase();
  const { dueMinor } = moneyOf(order.id);
  const choice = order.expected_payment_method === 'card' ? 'card' : 'cash';
  const fields = {
    deliveryId: delivery.id,
    driverId: delivery.driver_id,
    collectMinor: dueMinor,
    collect: dueMinor > 0 ? choice : 'paid',
    currency: getTenantCurrency(db),
  };
  if (reference) return { ...fields, reference };
  const customer = db
    .prepare('SELECT name, phone FROM customers WHERE id = ?')
    .get(order.customer_id) as { name: string | null; phone: string | null } | undefined;
  const items = db
    .prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id')
    .all(order.id) as any[];
  return {
    ...fields,
    number: String(order.order_number).slice(0, 40),
    customer: {
      name: (customer?.name ?? '').slice(0, 120),
      phone: (customer?.phone ?? '').replace(/[^\d+]/g, ''),
    },
    address: String(order.delivery_address ?? '').slice(0, 500),
    note: String(order.special_instructions ?? '').slice(0, 500),
    lines: items
      .filter((item) => !isTerminalItemStatus(item.status) && item.quantity > 0)
      .slice(0, 100)
      .map((item) => ({ name: String(item.product_name).slice(0, 200), quantity: item.quantity })),
  };
}

const change = (id: string, fields: Partial<Delivery>) => {
  const names = Object.keys(fields);
  getDatabase()
    .prepare(`UPDATE dunch_deliveries SET ${names.map((n) => `${n} = ?`).join(', ')} WHERE id = ?`)
    .run(...Object.values(fields), id);
};

/** Typed in while the plan was stopped: settled on this till only (pos-connection.md, 2). */
const ONLY_HERE = 'only here';

function report(delivery: Delivery): void {
  const db = getDatabase();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(delivery.order_id) as any;
  const onList = delivery.told !== null && delivery.told !== ONLY_HERE;
  if (!order || order.type !== 'delivery') {
    if (onList) queueAction('delivery.take_back', '', { deliveryId: delivery.id });
    change(delivery.id, { state: 'returned', told: null });
    return;
  }
  const staff = staffOf(order.user_id);
  const money = moneyOf(order.id);
  if (order.status === 'cancelled' || money.refunded) {
    const reason = String(order.cancellation_reason || 'Refunded').slice(0, 200);
    if (onList) queueAction('delivery.returned', staff, { deliveryId: delivery.id, reason });
    change(delivery.id, { state: 'returned' });
    return;
  }
  if (!delivery.driver_id) {
    if (onList) queueAction('delivery.take_back', staff, { deliveryId: delivery.id });
    if (delivery.told) change(delivery.id, { told: null, given_at: null });
    return;
  }
  // The driver leaves with the bill, so the amount is final by then.
  if (!money.billed || newsOf(delivery)?.deliveredAt || delivery.told === ONLY_HERE) return;
  const row = db.prepare('SELECT * FROM dunch_orders WHERE till_order_id = ?').get(order.id) as
    | Row
    | undefined;
  const reference = row ? orderOf(row).reference : null;
  const given_at = delivery.given_at ?? now();
  if (!reference && currentPlan().state === 'stopped') {
    if (!delivery.told) change(delivery.id, { told: ONLY_HERE, given_at });
    return;
  }
  const fields = giveFields(delivery, order, reference);
  const told = JSON.stringify([fields.driverId, fields.collectMinor, fields.collect]);
  if (told === delivery.told) return;
  queueAction('delivery.give', staff, fields);
  change(delivery.id, { told, given_at });
}

/** Looks at every open delivery and tells Dunch what is new. */
export function reportDeliveries(): void {
  const db = getDatabase();
  for (const delivery of openDeliveries()) {
    try {
      db.transaction(() => report(delivery))();
    } catch (error) {
      console.error(`[Dunch] Delivery ${delivery.id}:`, (error as Error).message);
    }
  }
  closeDetails();
}

/**
 * The shift is over and nobody settled the driver: Dunch forgets the customers' details. The
 * money still waits here.
 */
function closeDetails(): void {
  const db = getDatabase();
  if (db.prepare("SELECT 1 FROM cash_sessions WHERE status = 'open'").get()) return;
  const { at } = db.prepare('SELECT MAX(closed_at) AS at FROM cash_sessions').get() as {
    at: string | null;
  };
  if (!at) return;
  const rows = db
    .prepare(
      `SELECT id FROM dunch_deliveries
       WHERE state = 'open' AND details_closed = 0 AND told LIKE '[%' AND given_at <= ?`,
    )
    .all(at) as { id: string }[];
  if (!rows.length) return;
  db.transaction(() => {
    queueAction('deliveries.close', '', { deliveryIds: rows.map((row) => row.id) });
    for (const row of rows) change(row.id, { details_closed: 1 });
  })();
}

// ── The driver comes back ───────────────────────────────────────────────────

function lineOf(delivery: Delivery) {
  const order = getDatabase()
    .prepare('SELECT * FROM orders WHERE id = ?')
    .get(delivery.order_id) as any;
  const money = moneyOf(delivery.order_id);
  const news = newsOf(delivery);
  const returned = delivery.state === 'returned';
  const status = returned
    ? 'returned'
    : news?.failedAt
      ? 'failed'
      : news?.deliveredAt
        ? 'delivered'
        : news?.pickedUpAt
          ? 'on_the_way'
          : 'given';
  return {
    deliveryId: delivery.id,
    orderId: delivery.order_id,
    driverId: delivery.driver_id,
    number: money.number || String(order?.order_number ?? ''),
    at: parseDbTimestamp(money.at ?? order.created_at).toISOString(),
    choice: order?.expected_payment_method === 'card' ? 'card' : 'cash',
    paid: news?.paid ?? null,
    status,
    amountMinor: returned || status === 'failed' ? money.paidMinor : money.dueMinor,
    /** What counts for "To collect". */
    dueMinor: returned || status === 'failed' ? 0 : money.dueMinor,
  };
}

const today = () =>
  businessDateForInstant({
    instant: new Date(),
    timezone: tenantTimezone(),
    startTime: tenantBusinessDayStartTime(getDatabase()),
  });

/** Billed on "Delivery" and still open: per driver, and those that have no driver yet. */
export function reconciliation() {
  const db = getDatabase();
  const drivers = db.prepare('SELECT * FROM dunch_drivers').all() as Driver[];
  const open = openDeliveries().filter((each) => each.driver_id && moneyOf(each.order_id).billed);
  const settled = db
    .prepare('SELECT * FROM dunch_reconciliations WHERE business_date = ? ORDER BY created_at')
    .all(today()) as any[];
  // Returned ones stay on the list until the driver is settled, struck through as in the drawing.
  const returned = db
    .prepare(
      `SELECT * FROM dunch_deliveries WHERE state = 'returned' AND reconciliation_id IS NULL
         AND driver_id IS NOT NULL AND given_at IS NOT NULL ORDER BY rowid`,
    )
    .all() as Delivery[];
  const noDriver = db
    .prepare(
      `SELECT o.id FROM orders o JOIN bills b ON b.order_id = o.id
       LEFT JOIN dunch_deliveries d ON d.order_id = o.id
       WHERE o.type = 'delivery' AND o.status <> 'cancelled' AND b.payment_status = 'paid'
         AND b.payment_details LIKE '%payment_method_id%'
         AND (d.id IS NULL OR (d.state = 'open' AND d.driver_id IS NULL))
       GROUP BY o.id ORDER BY o.id DESC LIMIT 200`,
    )
    .all() as { id: number }[];
  return {
    drivers: drivers
      .map((driver) => {
        const lines = [...open, ...returned]
          .filter((each) => each.driver_id === driver.id)
          .map(lineOf)
          .sort((a, b) => a.at.localeCompare(b.at) || a.orderId - b.orderId);
        const last = settled.filter((each) => each.driver_id === driver.id).at(-1);
        return {
          id: driver.id,
          name: driver.name,
          lines,
          toCollectMinor: lines.reduce((sum, line) => sum + line.dueMinor, 0),
          reconciledAt: last ? parseDbTimestamp(last.created_at).toISOString() : null,
        };
      })
      .filter((driver) => driver.lines.length || driver.reconciledAt),
    noDriver: noDriver
      .map(({ id }) => {
        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as any;
        const { number, dueMinor } = moneyOf(id);
        return { orderId: id, number, address: String(order.delivery_address ?? ''), dueMinor };
      })
      .filter((order) => order.dueMinor > 0),
  };
}

export interface HandedIn {
  driverId: string;
  /** What the screen showed: something may have changed since. */
  expectedMinor: number;
  cashMinor: number;
  cardMinor: number;
  reason: string;
}

/** The driver hands in one cash and one card total. The cash goes into the drawer of this shift. */
export function reconcile(input: HandedIn, userId: string): { ok: boolean; problem?: string } {
  const db = getDatabase();
  return db.transaction(() => {
    const driver = reconciliation().drivers.find((each) => each.id === input.driverId);
    const settled = driver?.lines.filter((line) => line.status !== 'failed') ?? [];
    if (!driver || !settled.length) return { ok: false, problem: 'nothing_to_settle' };
    if (driver.toCollectMinor !== input.expectedMinor) return { ok: false, problem: 'changed' };
    const difference = input.cashMinor + input.cardMinor - input.expectedMinor;
    if (difference !== 0 && !input.reason) return { ok: false, problem: 'reason_needed' };

    const day = today();
    if (input.cashMinor > 0) {
      requireOpenSessionForCash(db, userId);
      insertCashDrawerMovement(db, {
        businessDate: day,
        movementType: 'pay_in',
        amountCents: input.cashMinor,
        reason: `Driver: ${driver.name}`,
        createdBy: userId,
        cashSessionId: getOpenSession(db, userId)?.id ?? NO_CASH_SESSION_ID,
      });
    }
    const id = randomUUID();
    db.prepare(
      `INSERT INTO dunch_reconciliations
         (id, driver_id, business_date, expected_minor, cash_minor, card_minor, reason, user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      driver.id,
      day,
      input.expectedMinor,
      input.cashMinor,
      input.cardMinor,
      input.reason,
      userId,
      now(),
    );
    const staff = staffOf(userId);
    const deliveryIds = settled.map((line) => line.deliveryId);
    if (currentPlan().state === 'stopped') {
      // Its total waits for the bills until the shop pays again; the customers' details don't.
      queueAction('deliveries.close', staff, { deliveryIds });
    }
    queueAction('driver.reconcile', staff, {
      driverId: driver.id,
      day,
      deliveryIds,
      expectedMinor: input.expectedMinor,
      cashMinor: input.cashMinor,
      cardMinor: input.cardMinor,
      reason: input.reason,
    });
    for (const line of settled) {
      const returned = line.status === 'returned';
      change(line.deliveryId, {
        reconciliation_id: id,
        ...(!returned && { state: 'reconciled' }),
      });
      if (returned) continue;
      const row = db
        .prepare("SELECT * FROM dunch_orders WHERE till_order_id = ? AND state = 'placed'")
        .get(line.orderId) as Row | undefined;
      if (row) update(row.reference, { state: 'closed', result: 'delivered' });
    }
    return { ok: true };
  })();
}
