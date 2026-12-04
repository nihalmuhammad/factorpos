'use client';

// FactorPOS KOT till: Dine in / Takeaway / Express as three big coloured buttons.
// Express is a takeaway sale that always takes payment now (the pay-first flow).
// Colours: Dine in blue, Takeaway green, Express red (also on Place Order).

import { Package, UtensilsCrossed, Zap } from 'lucide-react';
import { useTranslations } from 'use-intl';
import type { Order } from '@/lib/types';
import { useCartStore } from '@/store/cart';

export type KotTab = 'dine_in' | 'takeaway' | 'express';

export const KOT_TAB_STYLES: Record<KotTab, { selected: string; idle: string; cta: string }> = {
  dine_in: {
    selected: 'bg-blue-600 text-white border-blue-600',
    idle: 'border-blue-300 text-blue-700 dark:text-blue-300',
    cta: 'bg-blue-600 hover:bg-blue-700 active:bg-blue-700 text-white',
  },
  takeaway: {
    selected: 'bg-green-600 text-white border-green-600',
    idle: 'border-green-300 text-green-700 dark:text-green-300',
    cta: 'bg-green-600 hover:bg-green-700 active:bg-green-700 text-white',
  },
  express: {
    selected: 'bg-red-600 text-white border-red-600',
    idle: 'border-red-300 text-red-700 dark:text-red-300',
    cta: 'bg-red-600 hover:bg-red-700 active:bg-red-700 text-white',
  },
};

const TAB_ICONS = { dine_in: UtensilsCrossed, takeaway: Package, express: Zap } as const;

export function currentKotTab(orderType: string, express: boolean): KotTab {
  if (express) return 'express';
  return orderType === 'takeaway' ? 'takeaway' : 'dine_in';
}

export default function KotOrderTypeTabs({
  isRestaurant,
  existingOrder,
  ariaLabel,
}: {
  isRestaurant: boolean;
  existingOrder?: Order | null;
  ariaLabel: string;
}) {
  const t = useTranslations('pos');
  const orderType = useCartStore((s) => s.orderType);
  const express = useCartStore((s) => s.express);
  const setOrderType = useCartStore((s) => s.setOrderType);
  const setExpress = useCartStore((s) => s.setExpress);
  const active = currentKotTab(orderType, express);
  const tabs: KotTab[] = isRestaurant
    ? ['dine_in', 'takeaway', 'express']
    : ['takeaway', 'express'];
  const labels: Record<KotTab, string> = {
    dine_in: t('orderTypeDineIn'),
    takeaway: t('orderTypeTakeaway'),
    express: t('orderTypeExpress'),
  };

  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-testid="pos-order-type-tabs"
      data-kot-tabs="true"
      className="grid w-full gap-1"
      style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
    >
      {tabs.map((tab) => {
        const Icon = TAB_ICONS[tab];
        const selected = active === tab;
        // Adding to a saved order keeps its type; Express is a takeaway sale.
        const existingType = existingOrder?.type;
        const disabled = Boolean(
          existingOrder &&
          (tab === 'dine_in' ? existingType !== 'dine_in' : existingType !== 'takeaway'),
        );
        return (
          <button
            key={tab}
            type="button"
            aria-pressed={selected}
            data-testid={`pos-order-type-${tab}`}
            disabled={disabled}
            onClick={() => (tab === 'express' ? setExpress(true) : setOrderType(tab))}
            className={`touch-target flex h-9 min-w-0 items-center justify-center gap-1 rounded-lg border-2 px-1 text-[13px] font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              selected ? KOT_TAB_STYLES[tab].selected : `bg-card ${KOT_TAB_STYLES[tab].idle}`
            }`}
          >
            <Icon size={14} aria-hidden="true" className="shrink-0" />
            <span className="truncate">{labels[tab]}</span>
          </button>
        );
      })}
    </div>
  );
}
