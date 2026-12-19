import { useCallback } from 'react';
import { useTranslations } from 'use-intl';
import type { CartOrderType } from '@/store/cart';
import type { HeldOrder } from '@/store/held-orders';

/** Names a hold the same way everywhere: "Table T4", the customer label, or "Takeaway 3". */
export function useHeldOrderNaming(tableNames: Record<string, string>) {
  const t = useTranslations('pos');
  const typeLabel = useCallback(
    (type: CartOrderType | undefined) => {
      switch (type ?? 'dine_in') {
        case 'takeaway':
          return t('orderTypeTakeaway');
        case 'delivery':
          return t('orderTypeDelivery');
        case 'online':
          return t('orderTypeOnline');
        default:
          return t('orderTypeDineIn');
      }
    },
    [t],
  );
  const title = useCallback(
    (order: HeldOrder) => {
      if (order.tableId) {
        return t('heldTableTitle', { table: tableNames[order.tableId] ?? order.tableId });
      }
      if (order.label) return order.label;
      const type = typeLabel(order.orderType);
      return order.holdNumber ? `${type} ${order.holdNumber}` : type;
    },
    [t, tableNames, typeLabel],
  );
  return { title, typeLabel };
}
