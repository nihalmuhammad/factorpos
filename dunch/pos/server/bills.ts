// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Every sale of this till for the owner's dashboard. Looks for bills that changed since the
 * last time, so the billing code knows nothing about Dunch and a sale can never fail over it.
 * No customer's name, phone or address goes into a bill.
 */
import { createHash, randomUUID } from 'crypto';
import {
  getDatabase,
  getSettingValue,
  parseDbTimestamp,
  tenantBusinessDayStartTime,
} from '../../../main/db';
import { getCurrencyMinorUnitFactor } from '../../../main/countries';
import { upsertSettings } from '../../../main/routes/auth';
import { getOrdersWithItemsForBills } from '../../../main/services/bill-item-projection';
import { tenantTimezone } from '../../../main/services/cash-drawer-movements';
import { getTenantCurrency } from '../../../main/services/refund';
import { isCashTender } from '../../../main/services/shift-session-gate';
import { businessDateForInstant } from '../../../shared/business-date';
import { isExcludedFromBillReceipt } from '../../../shared/order-item-status';
import { isDeliveryPayment } from './delivery-payment';
import { referenceOf } from './orders';
import { queueLatest } from './outbox';

const SEEN = 'dunch_bills_seen';
const SALT = 'dunch_bills_salt';
/** Looks back a little each time, since the till saves times in whole seconds. */
const OVERLAP_MS = 10 * 60_000;
const CHUNK = 200;
const SOLD = ['paid', 'partially_refunded', 'refunded'];

type Method = 'cash' | 'card' | 'delivery' | 'other';

const dbTime = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** The till counts bills 1, 2, 3; Dunch needs ids that stay unique after a reset or a restore. */
function uuid(...parts: unknown[]): string {
  let salt = getSettingValue(SALT);
  if (!salt) {
    salt = randomUUID();
    upsertSettings(getDatabase(), { [SALT]: salt });
  }
  const hex = createHash('sha256')
    .update([salt, ...parts].join('|'))
    .digest('hex');
  const parted = [hex.slice(0, 8), hex.slice(8, 12), `8${hex.slice(13, 16)}`];
  return [...parted, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join('-');
}

function methodOf(payment: { method?: unknown; payment_method_id?: unknown }): Method {
  if (isCashTender(getDatabase(), payment)) return 'cash';
  if (payment.method === 'card') return 'card';
  return isDeliveryPayment(payment) ? 'delivery' : 'other';
}

function parsed(raw: unknown): any {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** "Chicken Mandi (Half)" */
function dishName(item: any): string {
  const chosen = [parsed(item.variant_selection)].flat();
  const sizes = chosen.map((each) => each?.option_name ?? each?.name ?? '').filter(Boolean);
  const name = String(item.product_name || '').trim() || '-';
  return sizes.length ? `${name} (${sizes.join(', ')})` : name;
}

/** The bill as Dunch takes it, without its version. */
function describe(row: any, order: any) {
  const db = getDatabase();
  const currency = getTenantCurrency(db);
  const factor = getCurrencyMinorUnitFactor(currency);
  const minor = (amount: unknown) => Math.round(Number(amount || 0) * factor);
  const money = (amount: unknown) => Math.max(0, minor(amount));
  const timezone = tenantTimezone();
  const startTime = tenantBusinessDayStartTime(db);
  const dayOf = (instant: Date) => businessDateForInstant({ instant, timezone, startTime });

  const payments = new Map<Method, number>();
  for (const each of [parsed(row.payment_details) ?? []].flat()) {
    if (!each || typeof each !== 'object' || money(each.amount) === 0) continue;
    const method = methodOf(each);
    payments.set(method, (payments.get(method) ?? 0) + money(each.amount));
  }
  const refunds = db
    .prepare('SELECT * FROM refunds WHERE bill_id = ? ORDER BY id')
    .all(row.id) as any[];
  const table = db
    .prepare('SELECT number AS name, COALESCE(section, floor) AS area FROM tables WHERE id = ?')
    .get(order.table_id) as { name: string; area: string | null } | undefined;
  const reference = referenceOf(order.id);
  const issued = parseDbTimestamp(row.paid_at || row.created_at);

  return {
    id: uuid('bill', row.id, row.created_at),
    number: String(row.bill_number),
    day: dayOf(issued),
    issuedAt: issued.toISOString(),
    // As in the till's own reports, a cancelled order is no sale.
    state: SOLD.includes(row.payment_status) && order.status !== 'cancelled' ? 'paid' : 'cancelled',
    type: order.type,
    ...(order.online_platform && { platform: String(order.online_platform) }),
    ...(reference && { reference }),
    ...(table && { table: { name: String(table.name), area: table.area ?? '' } }),
    lines: (order.items as any[])
      .filter((item) => !isExcludedFromBillReceipt(item.status))
      .slice(0, 500)
      .map((item) => ({
        name: dishName(item),
        quantity: Number(item.quantity),
        totalMinor: minor(item.total),
      })),
    subtotalMinor: money(row.subtotal),
    discountMinor: money(row.discount_amount),
    deliveryMinor: money(row.delivery_charge),
    taxMinor: money(row.tax_amount),
    totalMinor: money(row.total),
    currency,
    payments: [...payments].map(([method, amountMinor]) => ({ method, amountMinor })),
    refunds: refunds.map((refund) => {
      const at = parseDbTimestamp(refund.created_at);
      return {
        id: uuid('refund', refund.id, refund.created_at),
        at: at.toISOString(),
        day: dayOf(at),
        amountMinor: refund.amount_cents,
        method: methodOf(refund),
        ...(refund.reason && { reason: String(refund.reason) }),
      };
    }),
  };
}

/** Puts a bill in the queue if Dunch doesn't have it like this yet. */
function collect(row: any, order: any): void {
  if (!order) return;
  const bill = describe(row, order);
  const known = getDatabase()
    .prepare(
      `SELECT mark, json_extract(body, '$.version') AS version FROM dunch_outbox
       WHERE id = ? AND queue = 'bills'`,
    )
    .get(bill.id) as { mark: string | null; version: number } | undefined;
  if (!known && bill.state !== 'paid') return; // not paid yet, or cancelled before it was paid
  const mark = createHash('sha256').update(JSON.stringify(bill)).digest('hex');
  if (known?.mark === mark) return;
  // Two changes within a second, or a clock that was set back, still count up.
  const changed = parseDbTimestamp(row.updated_at).getTime() || Date.now();
  queueLatest('bills', { ...bill, version: Math.max(changed, (known?.version ?? 0) + 1) }, mark);
}

/** One part of the bills that changed. Answers whether that was all of them. */
export function collectBills(): boolean {
  const db = getDatabase();
  const startedAt = Date.now();
  const seen = JSON.parse(getSettingValue(SEEN) || '{"at":"","id":0}') as Position;
  const from = resume ?? {
    at: seen.at && dbTime(Math.min(parseDbTimestamp(seen.at).getTime(), startedAt) - OVERLAP_MS),
    id: 0,
  };
  const changed = db
    .prepare(
      `SELECT id, MAX(at) AS at FROM (
         SELECT id, at FROM (
           SELECT id, updated_at AS at FROM bills
           WHERE updated_at >= @at AND (updated_at, id) > (@at, @id)
           ORDER BY updated_at, id LIMIT @most)
         UNION ALL
         SELECT id, at FROM (
           SELECT b.id, o.updated_at AS at FROM orders o JOIN bills b ON b.order_id = o.id
           WHERE o.status = 'cancelled' AND o.updated_at >= @at AND (o.updated_at, b.id) > (@at, @id)
           ORDER BY o.updated_at, b.id LIMIT @most))
       GROUP BY id, at ORDER BY at, id LIMIT @most`,
    )
    .all({ ...from, most: CHUNK }) as Position[];
  if (changed.length) {
    const rows = db
      .prepare(`SELECT * FROM bills WHERE id IN (${changed.map(() => '?').join(',')})`)
      .all(...changed.map((each) => each.id)) as any[];
    const orders = getOrdersWithItemsForBills(db, rows);
    for (const row of rows) {
      try {
        collect(row, orders.get(Number(row.id)));
      } catch (error) {
        console.error(`[Dunch] Bill ${row.id} can't be sent:`, (error as Error).message);
      }
    }
  }
  const all = changed.length < CHUNK;
  resume = all ? null : changed[changed.length - 1];
  const now = resume ?? { at: dbTime(startedAt), id: 0 };
  // Saved now and then only: a later start looks back a little further.
  if (!all || !seen.at || startedAt - parseDbTimestamp(seen.at).getTime() > OVERLAP_MS / 2) {
    upsertSettings(db, { [SEEN]: JSON.stringify(now) });
  }
  return all;
}

type Position = { at: string; id: number };
/** Where a long first look goes on. */
let resume: Position | null = null;
