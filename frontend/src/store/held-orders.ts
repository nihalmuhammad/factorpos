import { create } from 'zustand';
import type { CartItem, Customer } from '@/lib/types';
import type { CartOrderType } from './cart';
import api from '@/lib/api';

const HELD_ORDERS_ENDPOINT = '/held-orders';

/** Order details a hold keeps besides its items; a hold from an older build has none. */
export interface HeldOrderDetails {
  orderType?: CartOrderType;
  /** KOT till Express (pay-now takeaway); comes back on the Express tab. */
  express?: boolean;
  /** The attached customer as "Name · phone" when the cart was held. */
  label?: string | null;
  customer?: Customer | null;
  deliveryAddress?: string;
  deliveryNote?: string;
  expectedPaymentMethod?: string;
  expectedPaymentMethodId?: number | null;
  onlinePlatform?: string;
  externalOrderId?: string;
  driverId?: string;
}

export interface HeldOrder extends HeldOrderDetails {
  id?: string;
  /** null for a hold kept without a table (any order type). */
  tableId: string | null;
  /** The n in "Takeaway n" for an unnamed hold without a table. */
  holdNumber?: number | null;
  items: CartItem[];
  customerId: number | string | null;
  guestCount: number;
  orderNotes: string;
  /** Charge choices saved with the cart; a hold written by an older build has none. */
  waivedChargeIds?: string[];
  optedInChargeIds?: string[];
  heldAt: string;
}

interface HeldOrdersState {
  /** Table holds, one per table. */
  orders: Record<string, HeldOrder>;
  /** Holds kept without a table, newest first. */
  parked: HeldOrder[];
  fetchHeldOrders: () => Promise<void>;
  holdOrder: (
    tableId: string,
    items: CartItem[],
    customerId: number | string | null,
    guestCount: number,
    orderNotes?: string,
    waivedChargeIds?: string[],
    optedInChargeIds?: string[],
    details?: HeldOrderDetails,
  ) => Promise<void>;
  /** Holds a cart without a table; the server names it "Takeaway 3" etc. when it has no label. */
  parkOrder: (
    order: Omit<HeldOrder, 'id' | 'tableId' | 'holdNumber' | 'heldAt'>,
  ) => Promise<HeldOrder>;
  /** Deletes a hold without a table and returns it, or null if another till took it first. */
  recallParkedOrder: (id: string) => Promise<HeldOrder | null>;
  removeParkedOrder: (id: string) => Promise<boolean>;
  restoreOrder: (tableId: string) => Promise<HeldOrder | null>;
  removeHeldOrder: (tableId: string, expectedHeldOrderId?: string) => Promise<boolean>;
  hasHeldOrder: (tableId: string) => boolean;
  getHeldOrder: (tableId: string) => HeldOrder | undefined;
}

interface HeldOrderDeleteResponse {
  success: boolean;
  deleted: boolean;
}

interface HeldOrderPostResponse {
  success: boolean;
  id?: string;
  holdNumber?: number | null;
}

function normalizeHeldOrder(order: HeldOrder): HeldOrder {
  return {
    ...order,
    tableId: order.tableId ?? null,
    orderType: order.orderType ?? 'dine_in',
    waivedChargeIds: Array.isArray(order.waivedChargeIds) ? order.waivedChargeIds : [],
    optedInChargeIds: Array.isArray(order.optedInChargeIds) ? order.optedInChargeIds : [],
  };
}

type HeldOrdersApiClient = Pick<typeof api, 'get' | 'post' | 'delete'>;

export const createHeldOrdersStore = (apiClient: HeldOrdersApiClient = api) =>
  create<HeldOrdersState>()((set, get) => {
    const tableMutationVersions = new Map<string, number>();
    let parkedMutationVersion = 0;
    let fetchSequence = 0;

    const getTableMutationVersion = (tableId: string) => tableMutationVersions.get(tableId) ?? 0;
    const markTableMutation = (tableId: string) => {
      tableMutationVersions.set(tableId, getTableMutationVersion(tableId) + 1);
    };

    const deleteHeldOrderState = async (tableId: string, expectedHeldOrderId?: string) => {
      const query = expectedHeldOrderId
        ? `?heldOrderId=${encodeURIComponent(expectedHeldOrderId)}`
        : '';
      const { data } = await apiClient.delete<HeldOrderDeleteResponse>(
        `${HELD_ORDERS_ENDPOINT}/${tableId}${query}`,
      );
      if (expectedHeldOrderId) {
        markTableMutation(tableId);
        set((state) => {
          const current = state.orders[tableId];
          if (!current || current.id !== expectedHeldOrderId) return state;
          const rest = { ...state.orders };
          delete rest[tableId];
          return { orders: rest };
        });
      }
      return data?.success === true && data.deleted === true;
    };

    const deleteParkedState = async (id: string) => {
      const { data } = await apiClient.delete<HeldOrderDeleteResponse>(
        `${HELD_ORDERS_ENDPOINT}/by-id/${encodeURIComponent(id)}`,
      );
      parkedMutationVersion++;
      set((state) => ({ parked: state.parked.filter((order) => order.id !== id) }));
      return data?.success === true && data.deleted === true;
    };

    return {
      orders: {},
      parked: [],

      fetchHeldOrders: async () => {
        const requestSequence = ++fetchSequence;
        const requestMutationVersions = new Map(tableMutationVersions);
        const requestParkedVersion = parkedMutationVersion;
        try {
          const { data } = await apiClient.get(HELD_ORDERS_ENDPOINT);
          if (data && data.orders && requestSequence === fetchSequence) {
            const fetchedOrders: Record<string, HeldOrder> = {};
            const fetchedParked: HeldOrder[] = [];
            for (const order of data.orders as HeldOrder[]) {
              if (order.tableId) fetchedOrders[order.tableId] = normalizeHeldOrder(order);
              else fetchedParked.push(normalizeHeldOrder(order));
            }
            if (requestParkedVersion === parkedMutationVersion) set({ parked: fetchedParked });
            set((state) => {
              const newOrders = { ...state.orders };
              const tableIds = new Set([
                ...Object.keys(state.orders),
                ...Object.keys(fetchedOrders),
              ]);
              for (const tableId of tableIds) {
                if (
                  getTableMutationVersion(tableId) !== (requestMutationVersions.get(tableId) ?? 0)
                )
                  continue;
                if (fetchedOrders[tableId]) newOrders[tableId] = fetchedOrders[tableId];
                else delete newOrders[tableId];
              }
              return { orders: newOrders };
            });
          }
        } catch (err) {
          console.error('Failed to fetch held orders', err);
          throw err;
        }
      },

      holdOrder: async (
        tableId,
        items,
        customerId,
        guestCount,
        orderNotes = '',
        waivedChargeIds: string[] = [],
        optedInChargeIds: string[] = [],
        details: HeldOrderDetails = {},
      ) => {
        try {
          const { customer, ...detailFields } = details;
          const { data } = await apiClient.post<HeldOrderPostResponse>(HELD_ORDERS_ENDPOINT, {
            tableId,
            items,
            customerId,
            guestCount,
            orderNotes,
            waivedChargeIds,
            optedInChargeIds,
            ...detailFields,
          });
          markTableMutation(tableId);
          set((state) => ({
            orders: {
              ...state.orders,
              [tableId]: {
                id: data?.id,
                tableId,
                items,
                customerId,
                guestCount,
                orderNotes,
                waivedChargeIds: [...waivedChargeIds],
                optedInChargeIds: [...optedInChargeIds],
                heldAt: new Date().toISOString(),
                ...details,
                orderType: details.orderType ?? 'dine_in',
                customer: customer ?? null,
              },
            },
          }));
        } catch (err) {
          console.error('Failed to hold order', err);
          throw err;
        }
      },

      parkOrder: async (order) => {
        const { customer, ...fields } = order;
        const { data } = await apiClient.post<HeldOrderPostResponse>(HELD_ORDERS_ENDPOINT, {
          ...fields,
          tableId: null,
        });
        const parked: HeldOrder = normalizeHeldOrder({
          ...order,
          customer: customer ?? null,
          id: data?.id,
          tableId: null,
          holdNumber: data?.holdNumber ?? null,
          heldAt: new Date().toISOString(),
        });
        parkedMutationVersion++;
        set((state) => ({ parked: [parked, ...state.parked] }));
        return parked;
      },

      recallParkedOrder: async (id) => {
        const order = get().parked.find((candidate) => candidate.id === id);
        if (!order) return null;
        const deleted = await deleteParkedState(id);
        return deleted ? order : null;
      },

      removeParkedOrder: async (id) => deleteParkedState(id),

      restoreOrder: async (tableId) => {
        const order = get().orders[tableId];
        if (!order) return null;
        try {
          const deleted = await deleteHeldOrderState(tableId, order.id);
          return deleted ? order : null;
        } catch (err) {
          console.error('Failed to restore order', err);
          throw err;
        }
      },

      removeHeldOrder: async (tableId, expectedHeldOrderId) => {
        try {
          return await deleteHeldOrderState(tableId, expectedHeldOrderId);
        } catch (err) {
          console.error('Failed to remove held order', err);
          throw err;
        }
      },

      hasHeldOrder: (tableId) => !!get().orders[tableId],

      getHeldOrder: (tableId) => get().orders[tableId],
    };
  });

export const useHeldOrdersStore = createHeldOrdersStore(api);
