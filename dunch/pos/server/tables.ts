// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Orders from the QR code on a table. They skip the cart: once accepted, the order goes on the
 * table's open order (or starts one) and to the kitchen printer. The first one waits for staff;
 * later ones, while the table is open, go through by themselves.
 */
import { getDatabase, getSettingValue, isKotPrintingEnabled, now } from '../../../main/db';
import { signFreshSessionToken } from '../../../main/routes/auth';
import { getServerPort } from '../../../main/server-state';
import {
  acceptAtDunch,
  agreedLines,
  cut,
  listOrders,
  orderOf,
  plain,
  rowOf,
  takeOff,
  tillLines,
  update,
  type DunchOrder,
  type Outcome,
  type Row,
} from './orders';
import { driverOf } from './drivers';
import { queueAction } from './outbox';
import { planAllows } from './plan';

/** A table as Dunch knows it. */
export interface DunchTable {
  id: string | null;
  name: string;
  area: string;
}
interface TillTable {
  id: string;
  name: string;
  area: string | null;
}
const OPEN = "status NOT IN ('completed', 'cancelled')"; // as in main/routes/tables.ts

type User = { id: string; name: string; email: string; role: string };

const tillTables = () =>
  getDatabase()
    .prepare(
      `SELECT id, number AS name, COALESCE(section, floor) AS area FROM tables
       WHERE is_active = 1 ORDER BY number`,
    )
    .all() as TillTable[];

// ── Which table of this till it is ──────────────────────────────────────────

/** The table staff linked, or the only one with this name (and this area, if two have it). */
export function tillTableOf(table: DunchTable, chosen?: string | null): string | null {
  const all = tillTables();
  const known = (id: string | null | undefined) => all.find((each) => each.id === id)?.id;
  const linked = getDatabase()
    .prepare('SELECT till_table_id AS id FROM dunch_tables WHERE table_id = ?')
    .get(table.id) as { id: string } | undefined;
  const right = known(chosen) ?? known(linked?.id);
  if (right) return right;
  const short = (name: string) => plain(name).replace(/^(table|طاولة)\s*/, '');
  const named = all.filter((each) => short(each.name) === short(table.name));
  const there = named.filter((each) => plain(each.area ?? '') === plain(table.area));
  if (named.length === 1) return named[0].id;
  return there.length === 1 ? there[0].id : null;
}

/** Staff say which table it is. Dunch's own tables are remembered; a typed name is not. */
export function chooseTable(reference: string, tillTableId: string): boolean {
  const row = rowOf(reference);
  const table = row && orderOf(row).table;
  if (!table || !tillTables().some((each) => each.id === tillTableId)) return false;
  update(reference, { till_table_id: tillTableId });
  if (table.id) {
    getDatabase()
      .prepare(
        `INSERT INTO dunch_tables (table_id, till_table_id) VALUES (?, ?)
         ON CONFLICT(table_id) DO UPDATE SET till_table_id = excluded.till_table_id`,
      )
      .run(table.id, tillTableId);
  }
  return true;
}

const openOrderOn = (tillTableId: string) =>
  getDatabase()
    .prepare(
      `SELECT * FROM orders WHERE table_id = ? AND ${OPEN}
       ORDER BY created_at DESC LIMIT 1`,
    )
    .get(tillTableId) as any;

// ── Accept, and on to the kitchen ───────────────────────────────────────────

/** The till's own order routes do the work, with the rights of the person it is for. */
async function askTill(user: User, path: string, body: object, key?: string) {
  const response = await fetch(`http://127.0.0.1:${getServerPort()}/api${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${signFreshSessionToken(user)}`,
      ...(key && { 'Idempotency-Key': key }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return {
    ok: response.ok,
    status: response.status,
    data: (await response.json().catch(() => null)) as any,
  };
}

function userFor(row: Row, tillTableId: string): User | undefined {
  const find = (id: unknown) =>
    getDatabase()
      .prepare('SELECT id, name, email, role FROM users WHERE id = ? AND is_active = 1')
      .get(id) as User | undefined;
  const owner = getDatabase()
    .prepare("SELECT id FROM users WHERE role = 'owner' AND is_active = 1 LIMIT 1")
    .get() as { id: string } | undefined;
  return find(row.placed_by) ?? find(openOrderOn(tillTableId)?.user_id) ?? find(owner?.id);
}

async function place(row: Row): Promise<Outcome> {
  const { reference } = row;
  const order = orderOf(row);
  const tillTableId = tillTableOf(order.table!, row.till_table_id);
  if (!tillTableId) return { ok: false, problem: 'unknown_table' };
  const user = userFor(row, tillTableId);
  if (!user) return { ok: false, problem: 'failed' };
  // The same person when it is tried again, so that the till knows it is the same request.
  update(reference, { placed_by: user.id, till_table_id: tillTableId });

  const lines = tillLines(order);
  if (!lines) return { ok: false, problem: 'unknown_dish' };
  const items = lines.map((line) => ({
    product_id: line.productId,
    variant_id: line.variantId ?? undefined,
    quantity: line.quantity,
    special_instructions: line.note || undefined,
    price_override: { price: line.price, reason: 'Online price' },
  }));
  const open = openOrderOn(tillTableId);
  const notes = [open?.special_instructions, order.note].filter(Boolean).join('\n');
  const answer = open
    ? await askTill(
        user,
        `/orders/${open.id}/items`,
        {
          items,
          dunch_reference: reference,
          ...(order.note && { special_instructions: cut(notes, 'max_order_notes_length', 200) }),
        },
        `dunch-${reference}`,
      )
    : await askTill(
        user,
        '/orders',
        {
          type: 'dine_in',
          table_id: tillTableId,
          guest_count: 1,
          external_order_id: reference,
          items,
          special_instructions: cut(order.note || '', 'max_order_notes_length', 200) || undefined,
        },
        `dunch-${reference}`,
      );
  if (!answer.ok) {
    console.warn(`[Dunch] Table order not placed: ${answer.status} ${answer.data?.error ?? ''}`);
    return { ok: false, problem: 'not_placed', detail: String(answer.data?.error ?? '') };
  }
  const added: any[] = answer.data.added_items ?? answer.data.order.items;
  const orderId = answer.data.order.id;
  const prints = printsTickets();
  if (prints) printing.add(reference);
  getDatabase().transaction(() => {
    // For a new order, the till's own route already took it off.
    if (open && order.discountMinor > 0) takeOff(orderId, order);
    update(reference, {
      state: 'placed',
      till_order_id: orderId,
      told: JSON.stringify(agreedLines(order)),
      item_ids: JSON.stringify(added.map((item) => item.id)),
      problem: null,
      to_print: prints ? 1 : 0,
    });
  })();
  if (prints) await print(rowOf(reference)!, user).finally(() => printing.delete(reference));
  return { ok: true };
}

/**
 * On the till's printer. A till that prints through the screen has none here: then the screen
 * finds the order under "to print".
 */
async function print(row: Row, user: User): Promise<void> {
  const ticket = ticketOf(row);
  const answer = await askTill(user, '/printers/print-kot', {
    orderId: row.till_order_id,
    items: ticket.items,
    useUnicode: getSettingValue('printer_use_unicode') === 'true',
  }).catch(() => null);
  if (answer?.ok) update(row.reference, { to_print: 0 });
}

/** What the kitchen has to make for this order, and not what the table ordered before. */
export function ticketOf(row: Row) {
  const db = getDatabase();
  const ids = JSON.parse(row.item_ids || '[]') as number[];
  const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(row.till_order_id) as any;
  const table = db.prepare('SELECT number FROM tables WHERE id = ?').get(order?.table_id) as
    | { number: string }
    | undefined;
  const items = db
    .prepare(`SELECT * FROM order_items WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY id`)
    .all(...ids) as any[];
  return { ...order, table: table && { name: table.number }, items };
}

export function toPrint() {
  const rows = getDatabase()
    .prepare("SELECT * FROM dunch_orders WHERE state = 'placed' AND to_print = 1 ORDER BY rowid")
    .all() as Row[];
  return rows
    .filter((row) => !printing.has(row.reference))
    .map((row) => ({ reference: row.reference, order: ticketOf(row) }));
}
export const printed = (reference: string) => update(reference, { to_print: 0 });
export const tablesToChoose = () => tillTables();

/** One at a time: two orders of one table must not both start a new bill. */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work);
  queue = result.catch(() => {});
  return result;
}

export function acceptTableOrder(
  reference: string,
  staff: string,
  userId: string | null,
): Promise<Outcome> {
  return inTurn(async () => {
    const row = rowOf(reference);
    if (!row) return { ok: false, problem: 'not_found' };
    if (row.state === 'placed') return { ok: true, placed: true };
    if (!tillTableOf(orderOf(row).table!, row.till_table_id)) {
      return { ok: false, problem: 'unknown_table' };
    }
    if (userId) update(reference, { placed_by: userId });
    const accepted = await acceptAtDunch(reference, staff);
    if (!accepted.ok) return accepted;
    const placed = await place(rowOf(reference)!);
    if (!placed.ok) update(reference, { problem: String(placed.detail || placed.problem) });
    return placed.ok ? { ok: true, placed: true } : placed;
  });
}

/** At once, as nobody stands at the till; not in a shop without a kitchen printer. */
const printsTickets = () =>
  isKotPrintingEnabled() &&
  (getSettingValue('auto_print_kot') === 'true' ||
    getDatabase().prepare('SELECT 1 FROM printers LIMIT 1').get() !== undefined);

/** Given to the printer now, so the screen must not print it too. */
const printing = new Set<string>();

/** A later order of an open table: nobody has to tap. */
const goesByItself = (order: DunchOrder, chosen: string | null) =>
  order.kind === 'table' &&
  !order.needsTap &&
  tillLines(order) !== null &&
  tillTableOf(order.table!, chosen) !== null;

/** It should be through within half a minute. If not, staff have to see it. */
const needsNobody = (order: DunchOrder, chosen: string | null) =>
  goesByItself(order, chosen) && Date.now() - Date.parse(order.showAt) < 30_000;

let working = false;

/** After every poll: later orders of an open table, and accepted ones that didn't get through. */
export async function placeTableOrders(): Promise<void> {
  if (working) return;
  working = true;
  try {
    const rows = getDatabase()
      .prepare("SELECT * FROM dunch_orders WHERE state IN ('new', 'accepted') ORDER BY rowid")
      .all() as Row[];
    for (const row of rows) {
      const order = orderOf(row);
      if (order.kind !== 'table') continue;
      if (row.state === 'accepted' || goesByItself(order, row.till_table_id)) {
        await acceptTableOrder(row.reference, 'Automatic', null);
      }
    }
  } catch (error) {
    // No connection: it still waits, and the next poll tries again.
    console.warn('[Dunch] Table orders wait:', error instanceof Error ? error.message : error);
  } finally {
    working = false;
  }
}

/** The list for the screen, with what only this file knows about a table order. */
export const shownOrders = (from: string, to: string) =>
  listOrders(from, to).map((order) => ({
    ...order,
    tillTableId: order.table && tillTableOf(order.table, order.chosenTable),
    byItself: needsNobody(order, order.chosenTable),
    driverId: order.tillOrderId ? driverOf(order.tillOrderId) : null,
  }));

/** For the login screen, where nobody sees the orders: how many wait, and if one is late. */
export function waitingOrders() {
  const rows = getDatabase()
    .prepare(
      `SELECT * FROM dunch_orders
       WHERE state = 'new' OR (state = 'accepted' AND problem IS NOT NULL)`,
    )
    .all() as Row[];
  const waiting = rows
    // Accepted and stuck: the kitchen doesn't know yet.
    .filter((row) => row.state === 'accepted' || !needsNobody(orderOf(row), row.till_table_id))
    .map(orderOf)
    .filter((order) => Date.parse(order.showAt) <= Date.now());
  return {
    count: waiting.length,
    late: waiting.some((order) => Date.parse(order.lateAt) <= Date.now()),
    toPrint: toPrint().length,
  };
}

// ── Open and closed tables ──────────────────────────────────────────────────

type TableRef = { id: string } | { name: string; area: string };

/** How Dunch knows a table of this till: by its own code, or by name if that is clear. */
function refsOf(tillTableId: string, tables: DunchTable[]): TableRef[] {
  const linked = tables.filter((table) => table.id && tillTableOf(table) === tillTableId);
  if (linked.length) return linked.map((table) => ({ id: table.id! }));
  const all = tillTables();
  const name = all.find((each) => each.id === tillTableId)?.name;
  const clear = all.filter((each) => each.name === name).length === 1;
  return name && clear ? [{ name, area: '' }] : [];
}

/** With one code for all tables, guests typed the name themselves: "5" and "T5" are two. */
function typedNames(tillTableId: string, since: string): TableRef[] {
  const rows = getDatabase()
    .prepare('SELECT body FROM dunch_orders WHERE till_table_id = ? AND seen_at >= ?')
    .all(tillTableId, since) as { body: string }[];
  const tables = rows.map((row) => (JSON.parse(row.body) as DunchOrder).table);
  return tables.flatMap((table) => (table && !table.id ? [{ name: table.name, area: '' }] : []));
}

/** Tells Dunch which tables have an open order, so their guests' orders go straight through. */
export function reportTables(tables: DunchTable[]): void {
  if (!planAllows('tableOrders')) return;
  const db = getDatabase();
  const open = db
    .prepare(
      `SELECT o.table_id AS id, MAX(u.name) AS staff FROM orders o
       LEFT JOIN users u ON u.id = o.user_id
       WHERE o.type = 'dine_in' AND o.table_id IS NOT NULL AND o.${OPEN} GROUP BY o.table_id`,
    )
    .all() as { id: string; staff: string | null }[];
  const told = db.prepare('SELECT * FROM dunch_open_tables').all() as {
    till_table_id: string;
    body: string;
    at: string;
  }[];
  db.transaction(() => {
    for (const { id, staff } of open) {
      if (told.some((each) => each.till_table_id === id)) continue;
      const refs = refsOf(id, tables);
      for (const table of refs) queueAction('table.open', staff ?? '', { table });
      db.prepare('INSERT INTO dunch_open_tables (till_table_id, body, at) VALUES (?, ?, ?)').run(
        id,
        JSON.stringify(refs),
        now(),
      );
    }
    for (const { till_table_id: id, body, at } of told) {
      if (open.some((each) => each.id === id)) continue;
      const refs = [...JSON.parse(body), ...typedNames(id, earlier(at))];
      const each = new Map(refs.map((table) => [JSON.stringify(table), table]));
      for (const table of each.values()) queueAction('table.close', '', { table });
      db.prepare('DELETE FROM dunch_open_tables WHERE till_table_id = ?').run(id);
    }
  })();
}

/** The first phone order arrived before its table was open on the till. */
const earlier = (at: string) =>
  new Date(Date.parse(`${at.replace(' ', 'T')}Z`) - 3600_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
