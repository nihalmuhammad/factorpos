// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * WhatsApp orders on the till (orders from a table are in tables.ts): kept from the moment they arrive, accepted at Dunch first, then
 * put in the cart. Place Order links the till's own order to it; from there Dunch hears what
 * happens by looking at that order, so the till's order code knows nothing about Dunch.
 */
import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { getDatabase, getSettingValue, now, recordOrderAudit } from '../../../main/db';
import { getCurrencyFractionDigits, getCurrencyMinorUnitFactor } from '../../../main/countries';
import { parsePhoneE164 } from '../../../main/lib/phone';
import { findCustomerByCanonicalOrLegacyPhone } from '../../../main/routes/customers';
import { resolveEngineCharges } from '../../../main/routes/orders';
import { calculateOrderTotals, recomputeOrderTotals } from '../../../main/services/orders';
import { getTenantCurrency } from '../../../main/services/refund';
import { parseStoredChargeDefinitions } from '../../../shared/charges';
import { isTerminalItemStatus } from '../../../shared/order-item-status';
import { callDunch } from './client';
import { readLink } from './link';
import { queueAction } from './outbox';

/**
 * new: waits for staff. accepted: Dunch knows, not placed at the till yet. placed: has a till
 * order. closed: nothing more to do. taken: another till has it.
 */
type State = 'new' | 'accepted' | 'placed' | 'closed' | 'taken';

export interface Line {
  itemId: string;
  name: string;
  nameEn: string;
  nameAr: string;
  quantity: number;
  unitPriceMinor: number;
  totalMinor: number;
  note: string;
}
export interface DunchOrder {
  reference: string;
  kind: 'whatsapp' | 'table';
  type: 'delivery' | 'pickup' | 'dine_in';
  step: string;
  sentAt: string;
  lateAt: string;
  showAt: string;
  wantedAt: string | null;
  needsTap: boolean;
  table: { id: string | null; name: string; area: string } | null;
  customer: { name: string; phone: string };
  address: string;
  mapUrl: string;
  note: string;
  lines: Line[];
  deliveryMinor: number;
  discountMinor: number;
  couponCode: string | null;
  totalMinor: number;
  currency: string;
  payment: 'cash' | 'card';
  acceptedBy: { staff: string; tillId: string; at: string } | null;
}
export interface Row {
  reference: string;
  state: State;
  body: string;
  action_id: string | null;
  result: string | null;
  till_order_id: number | null;
  told: string | null;
  told_step: string | null;
  seen_at: string;
  till_table_id: string | null;
  placed_by: string | null;
  item_ids: string | null;
  to_print: number;
  problem: string | null;
}
type Dish = { productId: string; variantId: string | null };

export const rowOf = (reference: string) =>
  getDatabase().prepare('SELECT * FROM dunch_orders WHERE reference = ?').get(reference) as
    | Row
    | undefined;
export const orderOf = (row: Row) => JSON.parse(row.body) as DunchOrder;

export function update(reference: string, fields: Partial<Record<keyof Row, unknown>>): void {
  const names = Object.keys(fields);
  getDatabase()
    .prepare(
      `UPDATE dunch_orders SET ${names.map((name) => `${name} = ?`).join(', ')} WHERE reference = ?`,
    )
    .run(...Object.values(fields), reference);
}

// ── What arrives ────────────────────────────────────────────────────────────

/** Keeps every order of the poll, so that a missed one is still in the list tomorrow. */
export function keepOrders(orders: DunchOrder[]): void {
  const tillId = readLink()?.till.id;
  const db = getDatabase();
  const add = db.prepare(
    `INSERT INTO dunch_orders (reference, state, body, seen_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(reference) DO UPDATE SET state = excluded.state, body = excluded.body`,
  );
  db.transaction(() => {
    for (const order of orders) {
      const row = rowOf(order.reference);
      if (!row || row.state === 'new' || row.state === 'taken') {
        const mine = order.acceptedBy?.tillId === tillId;
        const state = order.step === 'new' ? 'new' : mine ? 'accepted' : 'taken';
        add.run(order.reference, state, JSON.stringify(order), now());
      } else if (orderOf(row).step !== order.step) {
        // Only how far it is: the dishes and prices stay as this till agreed to them.
        update(order.reference, { body: JSON.stringify({ ...orderOf(row), step: order.step }) });
      }
    }
    const open = new Set(orders.map((order) => order.reference));
    const waiting = db
      .prepare("SELECT reference FROM dunch_orders WHERE state IN ('new', 'accepted')")
      .all() as Pick<Row, 'reference'>[];
    for (const { reference } of waiting) {
      if (!open.has(reference)) update(reference, { state: 'closed', result: 'missed' });
    }
  })();
}

// ── Which dish of this till it is ───────────────────────────────────────────

export const plain = (name: string) =>
  name.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

/** The dish a line was linked to, or the only one with exactly this name. */
function dishOf(line: Line): Dish | null {
  const db = getDatabase();
  const linked = db
    .prepare(
      `SELECT d.product_id AS productId, d.variant_id AS variantId FROM dunch_dishes d
       JOIN products p ON p.id = d.product_id AND p.deleted_at IS NULL AND p.is_active = 1
       LEFT JOIN product_variants v ON v.id = d.variant_id
       WHERE d.item_id = ? AND (d.variant_id IS NULL OR v.is_active = 1)`,
    )
    .get(line.itemId) as Dish | undefined;
  if (linked) return linked;
  const wanted = new Set([line.nameEn, line.nameAr, line.name].filter(Boolean).map(plain));
  const dishes = db
    .prepare(
      `SELECT p.id AS productId, v.id AS variantId, p.name, v.name AS size FROM products p
       LEFT JOIN product_variants v ON v.product_id = p.id AND v.is_active = 1
       WHERE p.deleted_at IS NULL AND p.is_active = 1`,
    )
    .all() as (Dish & { name: string; size: string | null })[];
  const same = dishes.filter(({ name, size }) =>
    size === null
      ? wanted.has(plain(name))
      : wanted.has(plain(`${name} (${size})`)) || wanted.has(plain(`${name} - ${size}`)),
  );
  return same.length === 1 ? { productId: same[0].productId, variantId: same[0].variantId } : null;
}

export function linkDish(itemId: string, dish: Dish): boolean {
  const db = getDatabase();
  const known = db
    .prepare('SELECT id FROM products WHERE id = ? AND deleted_at IS NULL')
    .get(dish.productId);
  const sizes = db
    .prepare('SELECT id FROM product_variants WHERE product_id = ? AND is_active = 1')
    .all(dish.productId) as { id: string }[];
  const right = sizes.length
    ? sizes.some((size) => size.id === dish.variantId)
    : dish.variantId === null;
  if (!known || !right) return false;
  db.prepare(
    `INSERT INTO dunch_dishes (item_id, product_id, variant_id) VALUES (?, ?, ?)
     ON CONFLICT(item_id) DO UPDATE SET product_id = excluded.product_id, variant_id = excluded.variant_id`,
  ).run(itemId, dish.productId, dish.variantId);
  return true;
}

const unknownDishes = (order: DunchOrder) =>
  order.lines
    .filter((line) => !dishOf(line))
    .map(({ itemId, name, nameEn }) => ({ itemId, name: nameEn || name }));

// ── The list and the cart ───────────────────────────────────────────────────

export function listOrders(from: string, to: string) {
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM dunch_orders
       WHERE state IN ('new', 'accepted', 'placed') OR (seen_at >= ? AND seen_at < ?)
       ORDER BY seen_at DESC, rowid DESC LIMIT 500`,
    )
    .all(from, to) as Row[];
  return rows.map((row) => {
    const order = orderOf(row);
    const waits = row.state === 'new';
    return {
      ...order,
      state: row.state,
      result: row.result,
      tillOrderId: row.till_order_id,
      unknownDishes: waits || row.state === 'accepted' ? unknownDishes(order) : [],
      problem: row.problem,
      chosenTable: row.till_table_id,
    };
  });
}

function customerFor(order: DunchOrder) {
  // WhatsApp numbers always start with the country code.
  const typed = order.customer.phone.replace(/^(?!\+)/, '+');
  const phone = parsePhoneE164(typed, getSettingValue('country') || '');
  if (!phone) return null;
  const db = getDatabase();
  const known = findCustomerByCanonicalOrLegacyPhone(db, phone.e164, typed);
  if (known) return known;
  const id = `cust-${randomUUID()}`;
  db.prepare(
    `INSERT INTO customers (id, phone, name, country_code, address, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    phone.e164,
    order.customer.name || phone.e164,
    phone.countryCode,
    order.address || null,
    now(),
    now(),
  );
  return db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as any;
}

export const cut = (text: string, setting: string, standard: number) =>
  text.slice(0, Number(getSettingValue(setting)) || standard);

/** Same shape as a held order, which the POS page knows how to put in the cart. */
function cartFor(order: DunchOrder) {
  const db = getDatabase();
  const factor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
  const customer = customerFor(order);
  const charges = parseStoredChargeDefinitions(getSettingValue('custom_charges'));
  return {
    orderType: order.type === 'pickup' ? 'takeaway' : 'delivery',
    customer,
    customerId: customer?.id ?? null,
    guestCount: 1,
    orderNotes: cut(order.note || '', 'max_order_notes_length', 200),
    deliveryAddress: order.type === 'delivery' ? order.address : '',
    expectedPaymentMethod: order.type === 'delivery' ? order.payment : '',
    externalOrderId: order.reference,
    // The customer agreed to the total; a service charge on top would change it.
    waivedChargeIds: charges.map((charge) => charge.id),
    items: tillLines(order)!,
  };
}

/** The lines as dishes of this till. Null when it doesn't know one of them. */
export function tillLines(order: DunchOrder) {
  const factor = getCurrencyMinorUnitFactor(getTenantCurrency());
  const lines = order.lines.map((line) => ({
    ...dishOf(line),
    quantity: line.quantity,
    price: line.unitPriceMinor / factor,
    note: cut(line.note || '', 'max_item_notes_length', 100),
  }));
  return lines.every((line) => line.productId) ? (lines as (Dish & (typeof lines)[0])[]) : null;
}

// ── Accept and reject: asked at Dunch directly, never later ─────────────────

export type Outcome = { ok: boolean; problem?: string } & Record<string, unknown>;

async function ask(row: Row, type: string, staff: string, fields: object = {}) {
  const link = readLink();
  if (!link) return { ok: false, problem: 'not_connected' } as Outcome;
  // The same id again after a lost answer, so Dunch does it once.
  const known = row.action_id?.split(' ');
  const id = known?.[0] === type ? known[1] : randomUUID();
  update(row.reference, { action_id: `${type} ${id}` });
  const action = {
    id,
    type,
    at: new Date().toISOString(),
    staff,
    reference: row.reference,
    ...fields,
  };
  const answer = await callDunch('/actions', { key: link.key, body: { actions: [action] } });
  if (!answer.ok) return { ok: false, problem: answer.problem || 'failed' };
  return (answer.results?.[0] ?? { ok: false, problem: 'failed' }) as Outcome;
}

/** Somebody else was first, or the order changed: keep what Dunch says about it. */
function keepTruth(row: Row, outcome: Outcome): Outcome {
  if (outcome.order) keepOrders([outcome.order as DunchOrder, ...others(row.reference)]);
  const order = outcome.order as DunchOrder | undefined;
  return { ok: false, problem: outcome.problem, acceptedBy: order?.acceptedBy?.staff ?? null };
}
const others = (reference: string) =>
  (
    getDatabase()
      .prepare("SELECT * FROM dunch_orders WHERE state IN ('new', 'accepted') AND reference <> ?")
      .all(reference) as Row[]
  ).map(orderOf);

/** Checks that this till can make it, then asks Dunch: the first till wins. */
export async function acceptAtDunch(reference: string, staff: string): Promise<Outcome> {
  const row = rowOf(reference);
  if (!row) return { ok: false, problem: 'not_found' };
  const order = orderOf(row);
  if (row.state !== 'new' && row.state !== 'accepted') return { ok: false, problem: row.state };
  const missing = unknownDishes(order);
  if (missing.length) return { ok: false, problem: 'unknown_dish', dishes: missing };
  if (order.currency !== getTenantCurrency()) return { ok: false, problem: 'currency' };
  if (row.state === 'new') {
    const outcome = await ask(row, 'order.accept', staff);
    if (!outcome.ok) return keepTruth(row, outcome);
    const acceptedBy = { staff, tillId: readLink()?.till.id ?? '', at: new Date().toISOString() };
    const body = JSON.stringify({ ...order, step: 'accepted', acceptedBy });
    update(reference, { state: 'accepted', body, action_id: null });
  }
  return { ok: true };
}

export async function acceptOrder(reference: string, staff: string): Promise<Outcome> {
  const outcome = await acceptAtDunch(reference, staff);
  return outcome.ok ? { ok: true, cart: cartFor(orderOf(rowOf(reference)!)) } : outcome;
}

export async function rejectOrder(
  reference: string,
  staff: string,
  reason: string,
): Promise<Outcome> {
  const row = rowOf(reference);
  if (!row || row.state !== 'new') return { ok: false, problem: row?.state ?? 'not_found' };
  const outcome = await ask(row, 'order.reject', staff, { reason });
  if (!outcome.ok) return keepTruth(row, outcome);
  update(reference, { state: 'closed', result: `rejected: ${reason}`, action_id: null });
  return { ok: true };
}

// ── Place Order ─────────────────────────────────────────────────────────────

/**
 * In front of the till's own "create order": the customer pays what they saw on WhatsApp, also
 * when the till's price differs and whoever stands at the till.
 */
export function placeAtAgreedPrices(req: Request, res: Response, next: NextFunction): void {
  const body = req.body;
  // A later order of a table goes on the order that is open there.
  const onTable = /^\/\d+\/items$/.test(req.path);
  const reference = onTable ? body?.dunch_reference : body?.external_order_id;
  const known = onTable || req.path === '/';
  if (req.method !== 'POST' || !known || typeof reference !== 'string') return next();
  const row = rowOf(reference);
  if (!row || !Array.isArray(body.items)) return next();
  if (row.state !== 'accepted' && (onTable || row.state !== 'placed')) {
    res.status(409).json({ error: 'This WhatsApp order is not open any more', code: row.state });
    return;
  }
  const db = getDatabase();
  const order = orderOf(row);
  const currency = getTenantCurrency(db);
  const factor = getCurrencyMinorUnitFactor(currency);
  // Two dishes of the store can be one dish here, each with its own price.
  const agreed = new Map<string, number[]>();
  for (const line of order.lines) {
    const key = keyOf(dishOf(line));
    agreed.set(key, [...(agreed.get(key) ?? []), line.unitPriceMinor]);
  }
  let onlyAgreed = true;
  for (const item of body.items) {
    if (!item || typeof item !== 'object') continue;
    const variantId = item.variant_id ?? null;
    const prices = agreed.get(keyOf({ productId: String(item.product_id), variantId }));
    if (!prices) {
      if (item.price_override) onlyAgreed = false;
      continue;
    }
    const menu = variantId
      ? db.prepare('SELECT price FROM product_variants WHERE id = ?').get(variantId)
      : db.prepare('SELECT price FROM products WHERE id = ?').get(item.product_id);
    const menuPrice = Math.round(Number((menu as { price: number } | undefined)?.price) * factor);
    const shown = item.price_override
      ? Math.round(Number(item.price_override.price) * factor)
      : menuPrice;
    const price = prices.includes(shown) ? shown : prices[0];
    delete item.price_override;
    if (menuPrice !== price) {
      item.price_override = {
        price: price / factor,
        reason: onTable || order.kind === 'table' ? 'Online price' : 'WhatsApp price',
      };
    }
  }
  if (body.type === 'delivery') body.delivery_charge = order.deliveryMinor / factor;
  res.locals.agreedPrices = onlyAgreed;
  if (!onTable) res.locals.orderPlaced = (orderId: number) => placed(reference, orderId, order);
  next();
}

const keyOf = (dish: Dish | null) => `${dish?.productId ?? ''}|${dish?.variantId ?? ''}`;

/** Inside the till's own transaction: links the order and takes the coupon off. */
function placed(reference: string, orderId: number, agreed: DunchOrder): void {
  const row = rowOf(reference);
  if (row?.state !== 'accepted') {
    throw Object.assign(new Error('This WhatsApp order was already placed'), { statusCode: 409 });
  }
  if (agreed.discountMinor > 0) takeOff(orderId, agreed);
  update(reference, {
    state: 'placed',
    till_order_id: orderId,
    told: JSON.stringify(agreedLines(agreed)),
  });
}

/** Takes the order's discount off the till order, on top of what is already taken off. */
export function takeOff(orderId: number, agreed: DunchOrder): void {
  const db = getDatabase();
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as any;
  const currency = getTenantCurrency(db);
  const totals = calculateOrderTotals(db, orderId);
  const wanted =
    Number(order.discount_amount || 0) +
    agreed.discountMinor / getCurrencyMinorUnitFactor(currency);
  const discountAmount = Number(
    Math.min(wanted, totals.subtotal).toFixed(getCurrencyFractionDigits(currency)),
  );
  const charges = resolveEngineCharges(order, totals.subtotal, discountAmount);
  const { taxRollup, total, roundOff } = recomputeOrderTotals({
    tenantInfo: {
      country: getSettingValue('country') || '',
      business_type: getSettingValue('business_type') || 'restaurant',
      state_code: getSettingValue('state_code') || '',
      currency,
      taxes_enabled: getSettingValue('taxes_enabled') === 'true',
    },
    chargeContext: order,
    customer: order.customer_id
      ? (db.prepare('SELECT * FROM customers WHERE id = ?').get(order.customer_id) as any)
      : null,
    totals,
    discountAmount,
    taxScaling: 'when-discounted',
    appliedCharges: charges?.appliedCharges ?? null,
    chargeColumnOverrides: charges?.chargeColumnOverrides,
  });
  db.prepare(
    `UPDATE orders SET discount_amount = ?, discount_type = 'amount', discount_value = ?,
       discount_reason = ?, tax_amount = ?, tax_breakdown = ?, tax_snapshot = ?, total = ?,
       round_off = ?, updated_at = ? WHERE id = ?`,
  ).run(
    discountAmount,
    wanted,
    agreed.couponCode ? `Coupon ${agreed.couponCode}` : 'WhatsApp discount',
    taxRollup.taxAmount,
    JSON.stringify(taxRollup.breakdowns),
    taxRollup.snapshotJson,
    total,
    roundOff,
    now(),
    orderId,
  );
  recordOrderAudit(db, {
    orderId,
    actorUserId: order.user_id,
    action: 'order_discount_applied',
    details: { discount_type: 'amount', discount_value: wanted },
  });
}

// ── What happened to it at the till ─────────────────────────────────────────

/** What the customer pays for, whatever the lines are called: to see if staff changed it. */
type Paid = { dishes: Record<string, number[]>; delivery: number; discount: number; type: string };

function sumUp(lines: { key: string; quantity: number; minor: number }[]) {
  const dishes: Paid['dishes'] = {};
  for (const { key, quantity, minor } of lines) {
    const [had, paid] = dishes[key] ?? [0, 0];
    dishes[key] = [had + quantity, paid + minor];
  }
  return Object.fromEntries(Object.entries(dishes).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export const agreedLines = (order: DunchOrder): Paid => ({
  dishes: sumUp(
    order.lines.map((line) => ({
      key: keyOf(dishOf(line)),
      quantity: line.quantity,
      minor: line.totalMinor,
    })),
  ),
  delivery: order.deliveryMinor,
  discount: order.discountMinor,
  type: order.type,
});

/**
 * A table can have several orders on one bill. Each guest only hears about their own dishes,
 * never about what a waiter added. A dish that staff changed is a new line on the till.
 */
function ownItems(row: Row, all: any[]): any[] {
  if (!row.item_ids) return all;
  const own = new Set(JSON.parse(row.item_ids) as number[]);
  const edits = getDatabase()
    .prepare(
      `SELECT order_item_id AS old, json_extract(details_json, '$.new_item_id') AS new
       FROM order_audit_log WHERE order_id = ? AND action = 'item_edited' ORDER BY id`,
    )
    .all(row.till_order_id) as { old: unknown; new: number | null }[];
  for (const edit of edits) if (edit.new && own.has(Number(edit.old))) own.add(edit.new);
  return all.filter((item) => own.has(item.id));
}

function reportChange(row: Row, order: any, staff: string): void {
  const db = getDatabase();
  if (db.prepare('SELECT 1 FROM bills WHERE order_id = ?').get(order.id)) return; // too late
  const agreed = orderOf(row);
  const factor = getCurrencyMinorUnitFactor(getTenantCurrency(db));
  const minor = (amount: unknown) => Math.round(Number(amount || 0) * factor);
  const all = db
    .prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id')
    .all(order.id) as any[];
  const items = ownItems(
    row,
    all.filter((item) => !isTerminalItemStatus(item.status) && item.quantity > 0),
  );
  if (!items.length) {
    if (agreed.kind !== 'table') return;
    const reason = 'Cancelled by the restaurant';
    const fields = { reference: row.reference, reason, manager: staff || 'Manager' };
    queueAction('order.cancel', staff, fields);
    update(row.reference, { state: 'closed', result: `cancelled: ${reason}` });
    return;
  }
  const key = (item: any) => keyOf({ productId: item.product_id, variantId: item.variant_id });
  const type =
    agreed.kind === 'table'
      ? agreed.type
      : order.type === 'delivery'
        ? 'delivery'
        : order.type === 'takeaway'
          ? 'pickup'
          : agreed.type;
  const paid: Paid = {
    dishes: sumUp(
      items.map((item) => ({
        key: key(item),
        quantity: item.quantity,
        minor: minor(item.total),
      })),
    ),
    delivery: type !== 'delivery' ? 0 : minor(order.delivery_charge),
    // What staff take off a table's bill isn't about one guest's order.
    discount: agreed.kind === 'table' ? agreed.discountMinor : minor(order.discount_amount),
    type,
  };
  const told = JSON.stringify(paid);
  if (told === row.told) return;

  const lines = items.map((item) => {
    const known = agreed.lines.find((line) => keyOf(dishOf(line)) === key(item));
    const linked = db
      .prepare('SELECT item_id FROM dunch_dishes WHERE product_id = ? AND variant_id IS ?')
      .get(item.product_id, item.variant_id) as { item_id: string } | undefined;
    const totalMinor = minor(item.total);
    // Dunch counts whole dishes; half a kilo becomes one line of its own.
    const whole = Number.isInteger(item.quantity) && totalMinor % item.quantity === 0;
    const quantity = whole ? item.quantity : 1;
    const name = (text: string) => (whole ? text : `${item.quantity} × ${text}`);
    return {
      itemId: known?.itemId ?? linked?.item_id ?? '',
      name: name(known?.name || item.product_name),
      ...(known && { nameEn: name(known.nameEn), nameAr: name(known.nameAr) }),
      quantity,
      unitPriceMinor: totalMinor / quantity,
      totalMinor,
      note: item.special_instructions || '',
    };
  });
  const sum = lines.reduce((all, line) => all + line.totalMinor, 0);
  const discountMinor = Math.min(paid.discount, sum);
  queueAction('order.change', staff, {
    reference: row.reference,
    lines,
    deliveryMinor: paid.delivery,
    discountMinor,
    totalMinor: sum + paid.delivery - discountMinor,
    ...(type !== (JSON.parse(row.told!) as Paid).type && { orderType: type }),
  });
  update(row.reference, { told });
}

/** Looks at every placed order and tells Dunch what is new, once and in the right order. */
export function reportOrders(): void {
  const db = getDatabase();
  const rows = db.prepare("SELECT * FROM dunch_orders WHERE state = 'placed'").all() as Row[];
  for (const row of rows) {
    db.transaction(() => {
      const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.till_order_id) as any;
      if (!order) return update(row.reference, { state: 'closed' });
      const { reference } = row;
      const last = db
        .prepare(
          `SELECT u.name FROM order_audit_log a JOIN users u ON u.id = a.actor_user_id
           WHERE a.order_id = ? ORDER BY a.id DESC LIMIT 1`,
        )
        .get(order.id) as { name: string } | undefined;
      const maker = db.prepare('SELECT name FROM users WHERE id = ?').get(order.user_id) as
        | { name: string }
        | undefined;
      const staff = last?.name ?? maker?.name ?? '';
      const tell = (step: string) => {
        queueAction('order.step', staff, { reference, step });
        update(reference, { told_step: step });
      };
      if (order.status === 'cancelled') {
        const reason = String(order.cancellation_reason || 'Cancelled by the restaurant');
        const fields = { reference, reason: reason.slice(0, 200), manager: staff || 'Manager' };
        queueAction('order.cancel', staff, fields);
        update(reference, { state: 'closed', result: `cancelled: ${reason}` });
        return;
      }
      reportChange(row, order, staff);
      if (rowOf(reference)?.state !== 'placed') return;
      let step = row.told_step;
      if (!step && order.release_status !== 'scheduled') tell((step = 'preparing'));
      if (order.type === 'delivery') {
        // On the way and delivered come from the driver.
        if (orderOf(row).step === 'delivered') update(reference, { state: 'closed' });
        return;
      }
      if (step === 'preparing' && ['ready', 'served', 'completed'].includes(order.status)) {
        tell((step = 'ready'));
      }
      if (step === 'ready' && order.status === 'completed') {
        // Dunch closes a table's orders with the table (tables.ts).
        if (orderOf(row).kind !== 'table') tell('delivered');
        update(reference, { state: 'closed', result: 'delivered' });
      }
    })();
  }
}

/** The WhatsApp order that a till order came from, for its bill. */
export function referenceOf(tillOrderId: number): string | null {
  const row = getDatabase()
    .prepare('SELECT reference FROM dunch_orders WHERE till_order_id = ? ORDER BY rowid LIMIT 1')
    .get(tillOrderId) as { reference: string } | undefined;
  return row?.reference ?? null;
}
