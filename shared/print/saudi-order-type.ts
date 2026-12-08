// FactorPOS: the order type printed on the Saudi simplified tax invoice, in English and
// Arabic, so staff and drivers can tell a dine-in bill from a takeaway or delivery one.
// It is printed text only: the signed invoice sent to ZATCA does not carry it.

export interface SaudiOrderTypeLabel {
  readonly en: string;
  readonly ar: string;
}

const LABELS: Readonly<Record<string, SaudiOrderTypeLabel>> = {
  dine_in: { en: 'Dine in', ar: 'محلي' },
  takeaway: { en: 'Takeaway', ar: 'سفري' },
  delivery: { en: 'Delivery', ar: 'توصيل' },
  online: { en: 'Online', ar: 'أونلاين' },
};

/** The label for an order type, or null for a type the invoice does not name. */
export function saudiOrderTypeLabel(type: unknown): SaudiOrderTypeLabel | null {
  return typeof type === 'string' ? (LABELS[type] ?? null) : null;
}

export interface SaudiDeliveryDetails {
  readonly name: string;
  readonly phone: string;
  readonly address: string;
}

/**
 * FactorPOS: a customer phone as the driver reads it on paper. A Saudi mobile
 * (+9665…, 9665…, 009665…, +966 05…, or 05…) prints in the local form grouped 3-3-4,
 * "056 868 1423". Anything else prints as stored, with spacing tidied. Print only:
 * the stored number is never changed.
 */
export function printablePhone(value: unknown): string {
  const stored = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!stored) return '';
  if (!/^\+?[\d\s().-]+$/.test(stored)) return stored; // not just a number: leave it
  const digits = stored.replace(/\D/g, '');
  const national = /^(?:00)?9660?(5\d{8})$/.exec(digits)?.[1] ?? /^0(5\d{8})$/.exec(digits)?.[1];
  if (!national) return stored;
  const local = `0${national}`;
  return `${local.slice(0, 3)} ${local.slice(3, 6)} ${local.slice(6)}`;
}

/**
 * FactorPOS: who and where a delivery invoice goes to, so the invoice can travel with
 * the food instead of a separate slip. The phone is grouped for reading (see
 * printablePhone). Null for other order types and
 * for a delivery order with nothing to print. The address is the order's own, then
 * the customer's saved one.
 */
export function saudiDeliveryDetails(
  order: unknown,
  contact: { readonly name?: unknown; readonly phone?: unknown },
): SaudiDeliveryDetails | null {
  const o = (order ?? {}) as {
    type?: unknown;
    delivery_address?: unknown;
    customer?: { address?: unknown } | null;
  };
  if (o.type !== 'delivery') return null;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const details = {
    name: text(contact.name),
    phone: printablePhone(contact.phone),
    address: text(o.delivery_address) || text(o.customer?.address),
  };
  return details.name || details.phone || details.address ? details : null;
}
