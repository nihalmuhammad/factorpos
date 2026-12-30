// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** Drivers and their money, from this till's own server (dunch/pos/server/drivers.ts). */
import { create } from 'zustand';
import api from '@/lib/api';
import type { Answer } from './api';
import { ask, useOrders } from './orders';

export interface Driver {
  id: string;
  name: string;
  onTheWay: number;
}
export interface DeliveryLine {
  deliveryId: string;
  orderId: number;
  driverId: string;
  number: string;
  at: string;
  choice: 'cash' | 'card';
  /** What the driver marked at the door. */
  paid: 'cash' | 'card' | null;
  status: 'given' | 'on_the_way' | 'delivered' | 'failed' | 'returned';
  amountMinor: number;
  dueMinor: number;
}
export interface Settling {
  drivers: {
    id: string;
    name: string;
    lines: DeliveryLine[];
    toCollectMinor: number;
    reconciledAt: string | null;
  }[];
  noDriver: { orderId: number; number: string; address: string; dueMinor: number }[];
}

export const useDrivers = create<{ drivers: Driver[]; load: () => Promise<void> }>((set) => ({
  drivers: [],
  load: async () => {
    const answer = await ask(() => api.get('/dunch/drivers'));
    if (answer.ok) set({ drivers: answer.drivers });
  },
}));

export async function chooseDriver(orderId: number, driverId: string | null): Promise<Answer> {
  const answer = await ask(() => api.post(`/dunch/deliveries/${orderId}`, { driverId }));
  await Promise.all([useOrders.getState().load(), useDrivers.getState().load()]);
  return answer;
}

export const loadSettling = () => ask(() => api.get('/dunch/reconciliation'));
export const settle = (input: object) => ask(() => api.post('/dunch/reconciliation', input));
