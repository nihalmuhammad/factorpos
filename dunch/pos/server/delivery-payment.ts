// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * "Delivery" as a payment type: the bill is settled, and the money is still with the driver. It
 * is one of the till's own extra payment methods, so receipts, reports and shifts know it.
 */
import type { NextFunction, Request, Response } from 'express';
import { getDatabase, getSettingValue, now } from '../../../main/db';
import { upsertSettings } from '../../../main/routes/auth';

const SETTING = 'dunch_delivery_payment';
export const NAME = 'Delivery';

export function deliveryMethodId(): number {
  const db = getDatabase();
  const kept = db
    .prepare('SELECT id FROM payment_methods WHERE id = ? AND is_active = 1')
    .get(Number(getSettingValue(SETTING))) as { id: number } | undefined;
  if (kept) return kept.id;
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO payment_methods (name, is_active, sort_order, created_at, updated_at)
       VALUES (?, 1, 0, ?, ?) ON CONFLICT(name) DO UPDATE SET is_active = 1`,
    ).run(NAME, now(), now());
    const { id } = db.prepare('SELECT id FROM payment_methods WHERE name = ?').get(NAME) as {
      id: number;
    };
    upsertSettings(db, { [SETTING]: String(id) });
    return id;
  })();
}

/** A payment as it is sent to the till, or as it is kept in a bill or a refund. */
export function isDeliveryPayment(payment: any): boolean {
  if (!payment || typeof payment !== 'object') return false;
  const id = payment.payment_method_id;
  if (id !== undefined && id !== null) return Number(id) === deliveryMethodId();
  return typeof payment.method === 'string' && payment.method.toLowerCase() === 'delivery';
}

const orderOfBill = (billId: unknown) =>
  getDatabase()
    .prepare(
      `SELECT o.type, d.state FROM bills b JOIN orders o ON o.id = b.order_id
       LEFT JOIN dunch_deliveries d ON d.order_id = o.id WHERE b.id = ?`,
    )
    .get(billId) as { type: string; state: string | null } | undefined;

const refuse = (res: Response, status: number, error: string, code: string) =>
  void res.status(status).json({ error, code });

/** In front of /api/bills: only for delivery orders, and final once the driver handed it in. */
export function guardBills(req: Request, res: Response, next: NextFunction): void {
  const [, billId, correcting] = /^\/([^/]+)\/payments?(\/\d+\/method)?$/.exec(req.path) ?? [];
  if (!billId || req.method === 'GET') return next();
  const order = orderOfBill(billId);
  if (correcting && order?.state === 'reconciled') {
    return refuse(res, 409, 'The driver has already handed in this money', 'driver_reconciled');
  }
  const lines = Array.isArray(req.body?.payments) ? req.body.payments : [req.body];
  if (order && order.type !== 'delivery' && lines.some(isDeliveryPayment)) {
    return refuse(res, 400, 'Delivery payment is for delivery orders only', 'delivery_only');
  }
  next();
}

/** The bill was left to the driver, who hasn't handed the money in yet. */
function driverHasMoney(billId: unknown): boolean {
  const bill = getDatabase().prepare('SELECT payment_details FROM bills WHERE id = ?').get(billId);
  const { payment_details: paid } = (bill ?? {}) as { payment_details?: string | null };
  const lines = [JSON.parse(paid || '[]')].flat();
  return (
    lines.length > 0 &&
    lines.every(isDeliveryPayment) &&
    orderOfBill(billId)?.state !== 'reconciled'
  );
}

/** In front of /api/refunds: money that the driver still has can't come out of the drawer. */
export function guardRefunds(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === 'POST' && req.path === '/' && req.body?.bill_id) {
    if (driverHasMoney(req.body.bill_id)) req.body.method = NAME;
  }
  next();
}

/** In front of /api/payment-methods: this one belongs to Dunch POS. */
export function guardMethods(req: Request, res: Response, next: NextFunction): void {
  const own = Number(/^\/(\d+)/.exec(req.path)?.[1]) === deliveryMethodId();
  if (req.method !== 'GET' && own) {
    return refuse(res, 409, 'Dunch POS needs this payment method for deliveries', 'delivery_kept');
  }
  if (req.method === 'GET' && req.path === '/') {
    const send = res.json.bind(res);
    const id = deliveryMethodId();
    res.json = (body: any) => {
      for (const each of body?.payment_methods ?? []) {
        if (each.id !== id) continue;
        each.for_delivery = true;
        if (req.query.bill_id && driverHasMoney(req.query.bill_id)) each.refund_only_here = true;
      }
      return send(body);
    };
  }
  next();
}
