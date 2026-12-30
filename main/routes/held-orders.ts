import { Router, Request, Response } from 'express';
import expressRateLimit from 'express-rate-limit';
import { isAllowedPrivateIp } from '../middleware/security';
import { getDatabase, now, withTxn } from '../db';
import { requirePermission } from '../services/authorization';
import { randomUUID } from 'crypto';
import {
  validateItemNotes,
  validateOrderNotes,
  validateProductQuantity,
} from './orders-validation';
import {
  CHARGE_ID_PATTERN,
  MAX_CHARGE_DEFINITIONS,
  MAX_CHARGE_ID_LENGTH,
} from '../../shared/charges';

const router = Router();
const heldOrderReadRateLimit = expressRateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => isAllowedPrivateIp(req.ip || req.socket.remoteAddress || ''),
});
const heldOrderWriteRateLimit = expressRateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req: Request) => isAllowedPrivateIp(req.ip || req.socket.remoteAddress || ''),
});

const TABLE_STATUS_HELD = 'held';
const TABLE_STATUS_AVAILABLE = 'available';

const HELD_ORDER_TYPES = ['dine_in', 'takeaway', 'delivery', 'online'] as const;
type HeldOrderType = (typeof HELD_ORDER_TYPES)[number];
const MAX_LABEL_LENGTH = 120;
const MAX_DELIVERY_TEXT_LENGTH = 500;
const MAX_SHORT_TEXT_LENGTH = 120;

interface HeldOrderRow {
  id: string;
  table_id: string | null;
  order_type: string | null;
  label: string | null;
  hold_number: number | null;
  express: number | null;
  delivery_address: string | null;
  delivery_note: string | null;
  expected_payment_method: string | null;
  expected_payment_method_id: number | null;
  online_platform: string | null;
  external_order_id: string | null;
  dunch_driver_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  customer_phone_digits: string | null;
  customer_country_code: string | null;
  customer_email: string | null;
  customer_address: string | null;
  customer_notes: string | null;
  customer_exists: number | null;
  items: string;
  customer_id: string | null;
  guest_count: number;
  order_notes: string | null;
  waived_charge_ids: unknown;
  opted_in_charge_ids: unknown;
  created_at: string;
  updated_at: string;
}

const MAX_HELD_ORDER_ITEMS = 100;
const MAX_IDENTIFIER_LENGTH = 128;
// Cart line ids are bounded digests (frontend/src/lib/cart-identity.ts), so this
// only guards against a client sending an oversized identifier.
const MAX_CART_LINE_ID_LENGTH = 2048;

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidIdentifier(value: unknown): value is string | number {
  return (
    (typeof value === 'string' &&
      value.trim().length > 0 &&
      value.length <= MAX_IDENTIFIER_LENGTH) ||
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
  );
}

function validateHeldOrderItem(item: unknown, db: any): void {
  if (
    !isRecord(item) ||
    typeof item.id !== 'string' ||
    item.id.length === 0 ||
    item.id.length > MAX_CART_LINE_ID_LENGTH
  ) {
    throw new Error('Each held-order item must have a valid id');
  }
  if (!isRecord(item.product) || !isValidIdentifier(item.product.id)) {
    throw new Error('Each held-order item must have a valid product');
  }
  if (typeof item.quantity !== 'number' || !Number.isFinite(item.quantity) || item.quantity <= 0) {
    throw new Error('Each held-order item must have a positive quantity');
  }
  if (!Number.isInteger(item.quantity)) {
    const product = db
      .prepare(
        'SELECT name, sale_unit, allow_fractional_quantity, weight_precision FROM products WHERE id = ? AND deleted_at IS NULL',
      )
      .get(item.product.id) as any;
    if (!product) throw new Error('Fractional held-order items must reference a catalog product');
    validateProductQuantity(product, item.quantity);
  }
  if (
    !Array.isArray(item.addons) ||
    item.addons.some((addon: unknown) => !isRecord(addon) || !isValidIdentifier(addon.id))
  ) {
    throw new Error('Held-order item addons must be an array of valid addons');
  }
  if (item.special_instructions !== undefined && typeof item.special_instructions !== 'string') {
    throw new Error('Item special instructions must be a string');
  }
  validateItemNotes(db, item.special_instructions);
}

/**
 * Charge choices are identifiers only: the engine stays authoritative about
 * which of them apply, so an id whose definition disappears while a cart sits
 * held is still stored rather than silently dropped.
 */
function sanitizeChargeSelection(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of charge ids`);
  if (value.length > MAX_CHARGE_DEFINITIONS) {
    throw new Error(`${field} must contain at most ${MAX_CHARGE_DEFINITIONS} charge ids`);
  }
  const ids: string[] = [];
  for (const candidate of value) {
    if (
      typeof candidate !== 'string' ||
      candidate.length === 0 ||
      candidate.length > MAX_CHARGE_ID_LENGTH ||
      !CHARGE_ID_PATTERN.test(candidate)
    ) {
      throw new Error(`${field} must contain valid charge ids`);
    }
    if (!ids.includes(candidate)) ids.push(candidate);
  }
  return ids;
}

/** A selection stored by an older or damaged build degrades to "no choices". */
function parseStoredChargeSelection(raw: unknown): string[] {
  try {
    return sanitizeChargeSelection(
      typeof raw === 'string' ? JSON.parse(raw) : raw,
      'stored charge selection',
    );
  } catch {
    return [];
  }
}

function optionalText(value: unknown, field: string, maxLength: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > maxLength)
    throw new Error(`${field} must be at most ${maxLength} characters`);
  return trimmed.length > 0 ? trimmed : null;
}

export interface HeldOrderInput {
  tableId: string | null;
  orderType: HeldOrderType;
  express: boolean;
  label: string | null;
  items: unknown[];
  customerId: string | number | null;
  guestCount: number;
  orderNotes: string;
  waivedChargeIds: string[];
  optedInChargeIds: string[];
  deliveryAddress: string | null;
  deliveryNote: string | null;
  expectedPaymentMethod: string | null;
  expectedPaymentMethodId: number | null;
  onlinePlatform: string | null;
  externalOrderId: string | null;
  driverId: string | null; // Dunch POS
}

function validateHeldOrderInput(body: any, db: any): HeldOrderInput {
  if (!isRecord(body)) {
    throw new Error('Request body must be an object');
  }
  const { tableId, items, customerId, guestCount, orderNotes } = body;
  if (
    tableId !== undefined &&
    tableId !== null &&
    (typeof tableId !== 'string' ||
      tableId.trim().length === 0 ||
      tableId.length > MAX_IDENTIFIER_LENGTH)
  ) {
    throw new Error('tableId must be a non-empty string when given');
  }
  const orderType = body.orderType ?? 'dine_in';
  if (!HELD_ORDER_TYPES.includes(orderType)) {
    throw new Error(`orderType must be one of ${HELD_ORDER_TYPES.join(', ')}`);
  }
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_HELD_ORDER_ITEMS) {
    throw new Error(`items must contain between 1 and ${MAX_HELD_ORDER_ITEMS} items`);
  }
  items.forEach((item) => validateHeldOrderItem(item, db));
  if (customerId !== undefined && customerId !== null && !isValidIdentifier(customerId)) {
    throw new Error('customerId must be a valid identifier');
  }
  if (guestCount !== undefined && (!Number.isSafeInteger(guestCount) || guestCount <= 0)) {
    throw new Error('guestCount must be a positive integer');
  }
  if (orderNotes !== undefined && orderNotes !== null && typeof orderNotes !== 'string') {
    throw new Error('orderNotes must be a string');
  }
  validateOrderNotes(db, orderNotes);
  if (body.express !== undefined && body.express !== null && typeof body.express !== 'boolean') {
    throw new Error('express must be a boolean');
  }
  const expectedPaymentMethodId = body.expectedPaymentMethodId ?? null;
  if (
    expectedPaymentMethodId !== null &&
    (!Number.isSafeInteger(expectedPaymentMethodId) || expectedPaymentMethodId <= 0)
  ) {
    throw new Error('expectedPaymentMethodId must be a positive integer');
  }
  return {
    tableId: typeof tableId === 'string' ? tableId : null,
    orderType,
    // Express is a takeaway sale paid now; on any other type the flag means nothing.
    express: body.express === true && orderType === 'takeaway',
    label: optionalText(body.label, 'label', MAX_LABEL_LENGTH),
    items,
    customerId: customerId ?? null,
    guestCount: guestCount ?? 1,
    orderNotes: orderNotes ?? '',
    waivedChargeIds: sanitizeChargeSelection(body.waivedChargeIds, 'waivedChargeIds'),
    optedInChargeIds: sanitizeChargeSelection(body.optedInChargeIds, 'optedInChargeIds'),
    deliveryAddress: optionalText(
      body.deliveryAddress,
      'deliveryAddress',
      MAX_DELIVERY_TEXT_LENGTH,
    ),
    deliveryNote: optionalText(body.deliveryNote, 'deliveryNote', MAX_DELIVERY_TEXT_LENGTH),
    expectedPaymentMethod: optionalText(
      body.expectedPaymentMethod,
      'expectedPaymentMethod',
      MAX_SHORT_TEXT_LENGTH,
    ),
    expectedPaymentMethodId,
    onlinePlatform: optionalText(body.onlinePlatform, 'onlinePlatform', MAX_SHORT_TEXT_LENGTH),
    externalOrderId: optionalText(body.externalOrderId, 'externalOrderId', MAX_SHORT_TEXT_LENGTH),
    driverId: optionalText(body.driverId, 'driverId', MAX_SHORT_TEXT_LENGTH),
  };
}

function parseStoredHeldOrder(row: HeldOrderRow): Record<string, unknown> | null {
  try {
    const items = JSON.parse(row.items);
    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > MAX_HELD_ORDER_ITEMS ||
      items.some((item) => !isRecord(item))
    ) {
      return null;
    }
    const orderType = HELD_ORDER_TYPES.includes(row.order_type as HeldOrderType)
      ? row.order_type
      : 'dine_in';
    return {
      id: row.id,
      tableId: row.table_id,
      orderType,
      label: row.label,
      holdNumber: row.hold_number,
      express: row.express === 1 && orderType === 'takeaway',
      items,
      customerId: row.customer_id,
      customer:
        row.customer_id && row.customer_exists
          ? {
              id: row.customer_id,
              name: row.customer_name ?? '',
              phone: row.customer_phone ?? '',
              phone_digits: row.customer_phone_digits,
              country_code: row.customer_country_code ?? '',
              email: row.customer_email,
              address: row.customer_address,
              notes: row.customer_notes,
            }
          : null,
      deliveryAddress: row.delivery_address ?? '',
      deliveryNote: row.delivery_note ?? '',
      expectedPaymentMethod: row.expected_payment_method ?? '',
      expectedPaymentMethodId: row.expected_payment_method_id ?? null,
      onlinePlatform: row.online_platform ?? '',
      externalOrderId: row.external_order_id ?? '',
      driverId: row.dunch_driver_id ?? '',
      guestCount:
        Number.isSafeInteger(row.guest_count) && row.guest_count > 0 ? row.guest_count : 1,
      orderNotes: row.order_notes || '',
      waivedChargeIds: parseStoredChargeSelection(row.waived_charge_ids),
      optedInChargeIds: parseStoredChargeSelection(row.opted_in_charge_ids),
      heldAt: row.created_at,
    };
  } catch {
    return null;
  }
}

const HELD_ORDERS_LIST_SQL = `
  SELECT h.*,
    c.id IS NOT NULL AS customer_exists,
    c.name AS customer_name, c.phone AS customer_phone, c.phone_digits AS customer_phone_digits,
    c.country_code AS customer_country_code, c.email AS customer_email,
    c.address AS customer_address, c.notes AS customer_notes
  FROM held_orders h
  LEFT JOIN customers c ON c.id = h.customer_id
  ORDER BY h.created_at DESC, h.rowid DESC
`;

class HoldConflictError extends Error {
  constructor(
    message: string,
    readonly code: 'TABLE_HAS_HELD_ORDER' | 'TABLE_OCCUPIED',
  ) {
    super(message);
  }
}

/** Smallest number not used by another unnamed hold of the same order type. */
function nextHoldNumber(db: ReturnType<typeof getDatabase>, orderType: HeldOrderType): number {
  const used = new Set(
    (
      db
        .prepare(
          `SELECT hold_number FROM held_orders
           WHERE table_id IS NULL AND order_type = ? AND hold_number IS NOT NULL`,
        )
        .all(orderType) as { hold_number: number }[]
    ).map((row) => row.hold_number),
  );
  let candidate = 1;
  while (used.has(candidate)) candidate++;
  return candidate;
}

router.get(
  '/',
  heldOrderReadRateLimit,
  requirePermission('held-orders.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      const rows = db.prepare(HELD_ORDERS_LIST_SQL).all() as HeldOrderRow[];
      const orders: Record<string, unknown>[] = [];
      let skippedCount = 0;
      for (const row of rows) {
        const order = parseStoredHeldOrder(row);
        if (order) orders.push(order);
        else {
          skippedCount++;
          console.warn(`[API] Skipping malformed held order ${row.id}`);
        }
      }
      res.json({ orders, skippedCount });
    } catch (error: any) {
      res.locals.postHogError = error;
      console.error('[API] Held orders fetch error:', error);
      res.status(500).json({ error: 'Internal server error' });
    }
  },
);

router.post(
  '/',
  heldOrderWriteRateLimit,
  requirePermission('held-orders.manage'),
  (req: Request, res: Response) => {
    try {
      const db = getDatabase();
      let input;
      try {
        input = validateHeldOrderInput(req.body, db);
      } catch (error: any) {
        return res.status(400).json({ error: error.message });
      }
      let heldOrderId = '';
      let holdNumber: number | null = null;
      try {
        withTxn(() => {
          if (input.tableId) {
            const existing = db
              .prepare('SELECT id FROM held_orders WHERE table_id = ?')
              .get(input.tableId);
            if (existing) {
              throw new HoldConflictError('Table already has a held order', 'TABLE_HAS_HELD_ORDER');
            }
            const activeOrder = db
              .prepare(
                `SELECT id FROM orders
                 WHERE table_id = ? AND status NOT IN ('completed', 'cancelled') LIMIT 1`,
              )
              .get(input.tableId);
            if (activeOrder) {
              throw new HoldConflictError('Table has an open order', 'TABLE_OCCUPIED');
            }
          } else if (!input.label) {
            holdNumber = nextHoldNumber(db, input.orderType);
          }
          heldOrderId = `ho-${randomUUID().slice(0, 8)}`;
          const timestamp = now();
          db.prepare(`
            INSERT INTO held_orders (id, table_id, order_type, express, label, hold_number, items,
              customer_id, guest_count, order_notes, waived_charge_ids, opted_in_charge_ids,
              delivery_address, delivery_note, expected_payment_method,
              expected_payment_method_id, online_platform, external_order_id,
              dunch_driver_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            heldOrderId,
            input.tableId,
            input.orderType,
            input.express ? 1 : 0,
            input.label,
            holdNumber,
            JSON.stringify(input.items),
            input.customerId === null ? null : String(input.customerId),
            input.guestCount || 1,
            input.orderNotes || '',
            JSON.stringify(input.waivedChargeIds),
            JSON.stringify(input.optedInChargeIds),
            input.deliveryAddress,
            input.deliveryNote,
            input.expectedPaymentMethod,
            input.expectedPaymentMethodId,
            input.onlinePlatform,
            input.externalOrderId,
            input.driverId,
            timestamp,
            timestamp,
          );

          if (input.tableId) {
            db.prepare('UPDATE tables SET status = ?, updated_at = ? WHERE id = ?').run(
              TABLE_STATUS_HELD,
              timestamp,
              input.tableId,
            );
          }
        });
      } catch (error) {
        if (error instanceof HoldConflictError) {
          return res.status(409).json({ error: error.message, code: error.code });
        }
        throw error;
      }

      // Return held order identity so clients can verify snapshot validity on deletion.
      res.json({ success: true, id: heldOrderId, holdNumber });
    } catch (error: any) {
      res.locals.postHogError = error;
      console.error('[API] Hold order error:', error);
      res.status(500).json({ error: 'Could not hold order' });
    }
  },
);

router.delete(
  '/by-id/:id',
  heldOrderWriteRateLimit,
  requirePermission('held-orders.manage'),
  (req: Request, res: Response) => {
    try {
      const id = req.params.id;
      const db = getDatabase();
      let deleted = false;
      withTxn(() => {
        const existing = db.prepare('SELECT table_id FROM held_orders WHERE id = ?').get(id) as
          | { table_id: string | null }
          | undefined;
        if (!existing) return;
        db.prepare('DELETE FROM held_orders WHERE id = ?').run(id);
        if (existing.table_id) {
          db.prepare(
            'UPDATE tables SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
          ).run(TABLE_STATUS_AVAILABLE, now(), existing.table_id, TABLE_STATUS_HELD);
        }
        deleted = true;
      });
      // Idempotent like the table route: another till may have recalled it first.
      res.json({ success: true, deleted });
    } catch (error: unknown) {
      res.locals.postHogError = error;
      console.error('[API] Delete held order error:', error);
      res.status(500).json({ error: 'Could not delete held order' });
    }
  },
);

router.delete(
  '/:tableId',
  heldOrderWriteRateLimit,
  requirePermission('held-orders.manage'),
  (req: Request, res: Response) => {
    try {
      const tableId = req.params.tableId;
      const expectedHeldOrderId =
        typeof req.query.heldOrderId === 'string' && req.query.heldOrderId.length > 0
          ? req.query.heldOrderId
          : null;

      if (!expectedHeldOrderId) {
        return res.json({ success: true, deleted: false });
      }

      const db = getDatabase();

      let deleted = false;
      withTxn(() => {
        const existing = db
          .prepare('SELECT id FROM held_orders WHERE table_id = ?')
          .get(tableId) as { id: string } | undefined;
        if (existing && existing.id === expectedHeldOrderId) {
          db.prepare('DELETE FROM held_orders WHERE table_id = ?').run(tableId);
          db.prepare(
            'UPDATE tables SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
          ).run(TABLE_STATUS_AVAILABLE, now(), tableId, TABLE_STATUS_HELD);
          deleted = true;
        }
      });

      // Deletion is idempotent; concurrent resumption or deletion is treated as success.
      res.json({ success: true, deleted });
    } catch (error: any) {
      res.locals.postHogError = error;
      console.error('[API] Delete held order error:', error);
      res.status(500).json({ error: 'Could not delete held order' });
    }
  },
);

export const heldOrderRoutes = router;
