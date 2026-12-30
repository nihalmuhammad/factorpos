// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** On the POS page: puts an accepted WhatsApp order in the cart, and holds what was there. */
import { useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import api from '@/lib/api';
import type { CartItem, Product } from '@/lib/types';
import { generateCartItemId, useCartStore } from '@/store/cart';
import { useOrders, type AgreedCart } from './orders';
import { useText } from './text';

/** Null when a dish isn't on sale on this POS. */
function linesOf(agreed: AgreedCart, products: Product[]): CartItem[] | null {
  const lines = agreed.items.map((item) => {
    const product = products.find((p) => p.id === item.productId);
    const variant = product?.variants?.find((v) => v.id === item.variantId) ?? null;
    if (!product || (item.variantId && !variant)) return null;
    const differs = Math.abs((variant ?? product).price - item.price) > 0.0001;
    const price_override = differs ? { price: item.price, reason: 'WhatsApp price' } : null;
    return {
      id: generateCartItemId(product.id, variant?.id ?? null, [], item.note, price_override),
      product,
      quantity: item.quantity,
      addons: [],
      special_instructions: item.note,
      variant,
      price_override,
    } as CartItem;
  });
  return lines.includes(null) ? null : (lines as CartItem[]);
}

function fillCart(agreed: AgreedCart, items: CartItem[]) {
  const cart = useCartStore.getState();
  cart.clearCart();
  cart.setOrderType(agreed.orderType); // first: it empties what belongs to another type
  cart.loadItems(
    items,
    null,
    agreed.customerId,
    agreed.guestCount,
    agreed.orderNotes,
    undefined,
    agreed.waivedChargeIds,
    [],
  );
  if (agreed.customer) cart.setCustomer(agreed.customer);
  cart.setDeliveryAddress(agreed.deliveryAddress);
  cart.setExpectedPaymentMethod(agreed.expectedPaymentMethod);
  cart.setExternalOrderId(agreed.externalOrderId);
}

export default function WhatsAppToCart(props: {
  /** Something is being paid, placed or asked right now: the order waits for it. */
  busy: boolean;
  addingToOrder: boolean;
  hold: () => Promise<boolean>;
}) {
  const { busy, addingToOrder } = props;
  const text = useText();
  const toCart = useOrders((s) => s.toCart);
  const holdRef = useRef(props.hold);
  const working = useRef(false);
  useEffect(() => {
    holdRef.current = props.hold;
  });

  useEffect(() => {
    if (toCart && addingToOrder) toast(text('cart.finishFirst'));
  }, [toCart, addingToOrder, text]);

  useEffect(() => {
    if (!toCart || busy || addingToOrder || working.current) return;
    const { inCart } = useOrders.getState();
    const put = async () => {
      const { items, externalOrderId } = useCartStore.getState();
      if (items.length > 0 && externalOrderId === toCart.externalOrderId) return;
      const { data } = await api.get('/products?active=1');
      const lines = linesOf(toCart, data.products);
      if (!lines) return void toast.error(text('cart.gone'));
      if (useCartStore.getState().items.length > 0 && !(await holdRef.current())) return;
      fillCart(toCart, lines);
    };
    working.current = true;
    // Whatever happens, the order stays under "In progress", with Continue on POS.
    void put()
      .catch(() => toast.error(text('problem.failed')))
      .finally(() => {
        working.current = false;
        inCart();
      });
  }, [toCart, busy, addingToOrder, text]);

  return null;
}
