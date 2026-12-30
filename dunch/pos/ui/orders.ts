// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** WhatsApp orders as this till's own server keeps them (dunch/pos/server/orders.ts). */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import api from '@/lib/api';
import type { Customer } from '@/lib/types';
import { usePosSettingsStore } from '@/store/pos-settings';
import type { Answer } from './api';

export interface OrderLine {
  itemId: string;
  name: string;
  nameEn: string;
  nameAr: string;
  quantity: number;
  totalMinor: number;
  note: string;
}
export interface WhatsAppOrder {
  reference: string;
  type: 'delivery' | 'pickup';
  state: 'new' | 'accepted' | 'placed' | 'closed' | 'taken';
  result: string | null;
  step: string;
  sentAt: string;
  lateAt: string;
  showAt: string;
  wantedAt: string | null;
  customer: { name: string; phone: string };
  address: string;
  note: string;
  lines: OrderLine[];
  deliveryMinor: number;
  discountMinor: number;
  totalMinor: number;
  currency: string;
  payment: 'cash' | 'card';
  acceptedBy: { staff: string } | null;
  unknownDishes: { itemId: string; name: string }[];
}
/** What Accept gives back, for the cart on the POS page. */
export interface AgreedCart {
  orderType: 'delivery' | 'takeaway';
  customer: Customer | null;
  customerId: string | null;
  guestCount: number;
  orderNotes: string;
  deliveryAddress: string;
  expectedPaymentMethod: string;
  externalOrderId: string;
  waivedChargeIds: string[];
  items: {
    productId: string;
    variantId: string | null;
    quantity: number;
    price: number;
    note: string;
  }[];
}

async function ask(call: () => Promise<{ data: unknown }>): Promise<Answer> {
  try {
    return (await call()).data as Answer;
  } catch (error) {
    const data = (error as { response?: { data?: Answer } }).response?.data;
    return data?.problem ? { ...data, ok: false } : { ok: false, problem: 'failed' };
  }
}

const path = (reference: string) => `/dunch/orders/${encodeURIComponent(reference)}`;

interface Orders {
  orders: WhatsAppOrder[];
  /** WhatsApp lost its connection, so new orders don't reach the till. */
  dropped: boolean;
  /** Accepted, and on its way to the cart of the POS page. */
  toCart: AgreedCart | null;
  days: { from: string; to: string } | null;
  load: () => Promise<void>;
  show: (days: { from: string; to: string } | null) => void;
  accept: (reference: string) => Promise<Answer>;
  reject: (reference: string, reason: string) => Promise<Answer>;
  link: (itemId: string, productId: string, variantId: string | null) => Promise<Answer>;
  inCart: () => void;
}

export const useOrders = create<Orders>((set, get) => ({
  orders: [],
  dropped: false,
  toCart: null,
  days: null,

  load: async () => {
    const { days } = get();
    const answer = await ask(() => api.get('/dunch/orders', { params: days ?? {} }));
    if (answer.ok && get().days === days) {
      set({
        orders: answer.orders,
        dropped: answer.whatsapp?.state === 'dropped',
      });
    }
  },
  show: (days) => {
    set({ days });
    void get().load();
  },
  accept: async (reference) => {
    const answer = await ask(() => api.post(`${path(reference)}/accept`, {}));
    if (answer.ok) set({ toCart: answer.cart });
    void get().load();
    return answer;
  },
  reject: async (reference, reason) => {
    const answer = await ask(() => api.post(`${path(reference)}/reject`, { reason }));
    void get().load();
    return answer;
  },
  link: async (itemId, productId, variantId) => {
    const dish = { itemId, productId, variantId };
    const answer = await ask(() => api.post('/dunch/orders/dishes', dish));
    await get().load();
    return answer;
  },
  inCart: () => set({ toCart: null }),
}));

/** The time now, so that "3 min" and the louder sound follow by themselves. */
export function useNow(everyMs = 5000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

export const isWaiting = (order: WhatsAppOrder, now: number) =>
  order.state === 'new' && Date.parse(order.showAt) <= now;
export const isLate = (order: WhatsAppOrder, now: number) => Date.parse(order.lateAt) <= now;
export const dishCount = (order: WhatsAppOrder) =>
  order.lines.reduce((all, line) => all + line.quantity, 0);
/** "WA-261230111938-EC3F" is long to say out loud; staff use the end. */
export const shortNumber = (order: WhatsAppOrder) => `#${order.reference.split('-').pop()}`;
/** WhatsApp gives the number with its country code and without the plus. */
export const phoneOf = (order: WhatsAppOrder) => order.customer.phone.replace(/^(?=\d)/, '+');
/** A dish's name in the language of this POS. */
export function useDishName(): (line: OrderLine) => string {
  const arabic = usePosSettingsStore((s) => s.language) === 'ar';
  return (line) => (arabic ? line.nameAr : line.nameEn) || line.name;
}
