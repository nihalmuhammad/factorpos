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
 * FactorPOS: who and where a delivery invoice goes to, printed in bold so the invoice
 * can travel with the food instead of a separate slip. Null for other order types and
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
    phone: text(contact.phone),
    address: text(o.delivery_address) || text(o.customer?.address),
  };
  return details.name || details.phone || details.address ? details : null;
}
