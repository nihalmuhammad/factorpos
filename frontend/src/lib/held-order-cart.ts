/**
 * Pure helpers for held carts: the name a hold shows, its item count and its
 * total. Kept free of stores so the rules can be tested on their own.
 */

import type { CartItem, Customer } from './types';
import { cartLineUnitPrice, normalizeOverridePrice } from './cart-price';

/** "Name · phone" for the attached customer, or null when there is nothing to show. */
export function customerHoldLabel(customer: Customer | null | undefined): string | null {
  if (!customer) return null;
  const label = [customer.name, customer.phone]
    .map((part) => (part ?? '').trim())
    .filter(Boolean)
    .join(' · ');
  return label || null;
}

/** Same pricing as the cart subtotal: line unit price plus add-ons, times quantity. */
export function heldItemsTotal(
  items: CartItem[],
  orderType: string | undefined,
  onlinePlatform: string | undefined,
): number {
  const onlinePlatformSelected = orderType === 'online' && (onlinePlatform ?? '').trim().length > 0;
  return items.reduce((sum, item) => {
    const unit = cartLineUnitPrice(item, onlinePlatformSelected);
    const quantity = Number(item.quantity) || 1;
    const addons = (item.addons || []).reduce(
      (total, addon) => total + (Number(addon.price) || 0) * (Number(addon.quantity) || 1),
      0,
    );
    return normalizeOverridePrice(sum + (unit + addons) * quantity);
  }, 0);
}

/** Whole quantities count as that many items; a weighed line (1.25 kg) counts as one. */
export function heldItemCount(items: CartItem[]): number {
  return items.reduce((count, item) => {
    const quantity = Number(item.quantity) || 0;
    return count + (Number.isInteger(quantity) ? quantity : 1);
  }, 0);
}
