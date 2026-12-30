// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** In the cart: what the customer agreed to pay, with the delivery fee and the discount. */
import { getCurrencyFractionDigits } from '@countries';
import { useAuthStore } from '@/store/auth';
import { useCartStore } from '@/store/cart';
import { useMoney } from './money';
import { shortNumber, useOrders } from './orders';
import { useText } from './text';

export default function WhatsAppInCart() {
  const text = useText();
  const money = useMoney();
  const reference = useCartStore((s) => s.externalOrderId);
  const subtotal = useCartStore((s) => s.subtotal());
  const currency = useAuthStore((s) => s.currentTenant?.currency ?? '');
  const order = useOrders((s) => s.orders).find((o) => o.reference === reference);
  if (!order) return null;
  const dishes = Math.round(subtotal * 10 ** getCurrencyFractionDigits(currency));
  const total = dishes + order.deliveryMinor - order.discountMinor;
  const row = (label: string, amount: string, bold = false) => (
    <div className={`flex justify-between ${bold ? 'text-sm font-bold' : ''}`}>
      <span>{label}</span>
      <span className="tabular-nums">{amount}</span>
    </div>
  );
  return (
    <div data-testid="whatsapp-in-cart" className="space-y-1 rounded-lg bg-primary/5 p-2 text-xs">
      <p className="font-semibold text-primary">
        {text('cart.agreed', { number: shortNumber(order) })}
      </p>
      {order.type === 'delivery' && row(text('orders.delivery'), money(order.deliveryMinor))}
      {order.discountMinor > 0 && row(text('orders.discount'), `−${money(order.discountMinor)}`)}
      {row(text('orders.total'), money(total), true)}
    </div>
  );
}
