// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** WhatsApp and table orders as this till's own server keeps them (dunch/pos/server/orders.ts). */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import api from '@/lib/api';
import type { Customer, Order } from '@/lib/types';
import { usePosSettingsStore } from '@/store/pos-settings';
import type { Answer } from './api';
import { useText } from './text';

export interface OrderLine {
  itemId: string;
  name: string;
  nameEn: string;
  nameAr: string;
  quantity: number;
  totalMinor: number;
  note: string;
}
export interface TillTable {
  id: string;
  name: string;
  area: string | null;
}
export interface WhatsAppOrder {
  reference: string;
  kind: 'whatsapp' | 'table';
  type: 'delivery' | 'pickup' | 'dine_in';
  /** A table order: what the guest's code or the guest says, and which table of this POS it is. */
  table: { id: string | null; name: string; area: string } | null;
  tillTableId: string | null;
  /** A later order of an open table goes to the kitchen without a tap. */
  byItself: boolean;
  /** Why an accepted table order isn't in the kitchen yet. */
  problem: string | null;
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
  /** Placed: the order on this till, and who delivers it. */
  tillOrderId: number | null;
  driverId: string | null;
  unknownDishes: { itemId: string; name: string }[];
}
/** Someone Dunch couldn't write to on WhatsApp. */
export interface Untold {
  id: string;
  reference: string;
  about: 'accepted' | 'ready' | 'changed' | 'rejected' | 'cancelled';
  customer: { name: string; phone: string };
}
/** What the bar on top says; null when there is nothing to say. */
export interface Notice {
  what: 'reminder' | 'stopped' | 'disconnected';
  payBy: string | null;
  /** Only the owner gets it. */
  payUrl: string | null;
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

export async function ask(call: () => Promise<{ data: unknown }>): Promise<Answer> {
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
  tables: TillTable[];
  /** Kitchen tickets that the POS computer still has to print. */
  toPrint: { reference: string; order: Order }[];
  /** WhatsApp lost its connection, so new orders don't reach the till. */
  dropped: boolean;
  untold: Untold[];
  notice: Notice | null;
  /** Accepted, and on its way to the cart of the POS page. */
  toCart: AgreedCart | null;
  days: { from: string; to: string } | null;
  load: () => Promise<void>;
  show: (days: { from: string; to: string } | null) => void;
  accept: (reference: string) => Promise<Answer>;
  reject: (reference: string, reason: string) => Promise<Answer>;
  link: (itemId: string, productId: string, variantId: string | null) => Promise<Answer>;
  chooseTable: (reference: string, tillTableId: string) => Promise<Answer>;
  printed: (reference: string) => Promise<void>;
  told: (id: string) => Promise<void>;
  inCart: () => void;
}

/** The menu as the open page has it: another number means Dunch changed a dish. */
let menu: number | null = null;

export const useOrders = create<Orders>((set, get) => ({
  orders: [],
  tables: [],
  toPrint: [],
  dropped: false,
  untold: [],
  notice: null,
  toCart: null,
  days: null,

  load: async () => {
    const { days } = get();
    const answer = await ask(() => api.get('/dunch/orders', { params: days ?? {} }));
    if (answer.ok && get().days === days) {
      set({
        orders: answer.orders,
        tables: answer.tables,
        toPrint: answer.toPrint,
        dropped: answer.whatsapp?.state === 'dropped',
        untold: answer.untold,
        notice: answer.notice,
      });
      // The POS page loads its dishes again.
      if (menu !== null && answer.menu !== menu) window.dispatchEvent(new Event('dunch-menu'));
      menu = answer.menu;
    }
  },
  show: (days) => {
    set({ days });
    void get().load();
  },
  accept: async (reference) => {
    const answer = await ask(() => api.post(`${path(reference)}/accept`, {}));
    if (answer.cart) set({ toCart: answer.cart });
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
  chooseTable: async (reference, tillTableId) => {
    const answer = await ask(() => api.post(`${path(reference)}/table`, { tillTableId }));
    await get().load();
    return answer;
  },
  printed: async (reference) => {
    set({ toPrint: get().toPrint.filter((each) => each.reference !== reference) });
    await ask(() => api.post(`${path(reference)}/printed`, {}));
  },
  told: async (id) => {
    set({ untold: get().untold.filter((each) => each.id !== id) });
    await ask(() => api.post(`/dunch/orders/told/${encodeURIComponent(id)}`, {}));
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
  notInKitchen(order) ||
  (order.state === 'new' && !order.byItself && Date.parse(order.showAt) <= now);
/** Accepted, so the guest waits for food that the kitchen doesn't know about. */
export const notInKitchen = (order: WhatsAppOrder) =>
  order.kind === 'table' && order.state === 'accepted' && order.problem !== null;
export const needsChoice = (order: WhatsAppOrder) =>
  order.unknownDishes.length > 0 || (order.kind === 'table' && !order.tillTableId);
export const isLate = (order: WhatsAppOrder, now: number) => Date.parse(order.lateAt) <= now;
export const dishCount = (order: WhatsAppOrder) =>
  order.lines.reduce((all, line) => all + line.quantity, 0);
/** "WA-261230111938-EC3F" is long to say out loud; staff use the end. */
export const shortNumber = (order: { reference: string }) => `#${order.reference.split('-').pop()}`;
/** WhatsApp gives the number with its country code and without the plus. */
export const phoneOf = (order: { customer: { phone: string } }) =>
  order.customer.phone.replace(/^(?=\d)/, '+');
/** "Table 5 · Hall", with this POS's own name for it when it is known. */
export function useTableName(): (order: WhatsAppOrder, withArea?: boolean) => string {
  const text = useText();
  const tables = useOrders((s) => s.tables);
  return (order, withArea = true) => {
    const known = tables.find((table) => table.id === order.tillTableId) ?? order.table;
    const name = known?.name ?? '';
    const whole = /^\d/.test(name) ? text('table.name', { name }) : name;
    return withArea && known?.area ? `${whole} · ${known.area}` : whole;
  };
}
/** A dish's name in the language of this POS. */
export function useDishName(): (line: OrderLine) => string {
  const arabic = usePosSettingsStore((s) => s.language) === 'ar';
  return (line) => (arabic ? line.nameAr : line.nameEn) || line.name;
}
