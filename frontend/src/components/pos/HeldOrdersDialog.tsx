'use client';

import { useCallback, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Trash2 } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Ltr } from '@/components/layout/Ltr';
import { useConfirm } from '@/hooks/use-confirm';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import { heldItemCount, heldItemsTotal } from '@/lib/held-order-cart';
import { parseDbTimestamp } from '@/lib/utils';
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

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  tableNames: Record<string, string>;
  tableHolds: HeldOrder[];
  parkedHolds: HeldOrder[];
  cartHasItems: boolean;
  /** Holds the current cart so another can be recalled; null when it needs a table first. */
  holdCurrentCart: (() => Promise<boolean>) | null;
  onRecall: (order: HeldOrder) => Promise<void>;
  onDelete: (order: HeldOrder) => Promise<void>;
}

export default function HeldOrdersDialog({
  open,
  onOpenChange,
  tableNames,
  tableHolds,
  parkedHolds,
  cartHasItems,
  holdCurrentCart,
  onRecall,
  onDelete,
}: Props) {
  const t = useTranslations('pos');
  const tCommon = useTranslations('common');
  const fmt = useFormatCurrency();
  const { formatTime } = useFormatDate();
  const { title, typeLabel } = useHeldOrderNaming(tableNames);
  const { confirm, ConfirmDialog } = useConfirm();
  const [pendingRecall, setPendingRecall] = useState<HeldOrder | null>(null);
  const [busy, setBusy] = useState(false);

  const rows = [...tableHolds, ...parkedHolds].sort(
    (a, b) => parseDbTimestamp(b.heldAt).getTime() - parseDbTimestamp(a.heldAt).getTime(),
  );

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  const recall = (order: HeldOrder) =>
    run(async () => {
      if (cartHasItems) {
        setPendingRecall(order);
        return;
      }
      await onRecall(order);
    });

  const holdThenRecall = () =>
    run(async () => {
      const order = pendingRecall;
      if (!order || !holdCurrentCart) return;
      const held = await holdCurrentCart();
      setPendingRecall(null);
      if (held) await onRecall(order);
    });

  const remove = (order: HeldOrder) =>
    run(async () => {
      const ok = await confirm(t('heldDeleteConfirm', { name: title(order) }), {
        title: t('heldOrdersTitle'),
        confirmLabel: tCommon('delete'),
        destructive: true,
      });
      if (ok) await onDelete(order);
    });

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next) setPendingRecall(null);
          onOpenChange(next);
        }}
      >
        <DialogContent className="sm:max-w-lg" data-testid="pos-held-orders-dialog">
          <DialogHeader>
            <DialogTitle>
              {t('heldOrdersTitle')} ({rows.length})
            </DialogTitle>
            <DialogDescription>{t('heldOrdersHint')}</DialogDescription>
          </DialogHeader>
          {pendingRecall ? (
            <div className="space-y-3">
              <p className="text-sm">
                {holdCurrentCart ? t('heldHoldCurrentFirst') : t('heldPlaceCurrentFirst')}
              </p>
              <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => setPendingRecall(null)}>
                  {tCommon('cancel')}
                </Button>
                {holdCurrentCart && (
                  <Button onClick={() => void holdThenRecall()} disabled={busy}>
                    {t('heldHoldAndRecall')}
                  </Button>
                )}
              </div>
            </div>
          ) : rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{t('heldOrdersEmpty')}</p>
          ) : (
            <div className="max-h-[60vh] divide-y divide-border overflow-y-auto">
              {rows.map((order) => (
                <div
                  key={order.id ?? `table-${order.tableId}`}
                  className="flex items-center gap-3 py-3"
                  data-testid="pos-held-order-row"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{title(order)}</div>
                    <div className="text-xs text-muted-foreground">
                      <span className="me-1.5 rounded bg-muted px-1.5 py-0.5">
                        {typeLabel(order.orderType)}
                      </span>
                      {formatTime(order.heldAt)} ·{' '}
                      {t('heldItemCount', { count: heldItemCount(order.items) })} ·{' '}
                      <Ltr>
                        {fmt(heldItemsTotal(order.items, order.orderType, order.onlinePlatform))}
                      </Ltr>
                    </div>
                  </div>
                  <Button size="sm" onClick={() => void recall(order)} disabled={busy}>
                    {t('heldRecall')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-label={tCommon('delete')}
                    title={tCommon('delete')}
                    onClick={() => void remove(order)}
                    disabled={busy}
                  >
                    <Trash2 size={14} />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>
      {ConfirmDialog}
    </>
  );
}
