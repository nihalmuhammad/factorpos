// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { getCurrencyFractionDigits } from '@countries';
import { useAuthStore } from '@/store/auth';

/** Dunch counts money in the smallest unit (6100 is 61.00). */
export function useMinorFactor(): number {
  const currency = useAuthStore((s) => s.currentTenant?.currency ?? '');
  return 10 ** getCurrencyFractionDigits(currency);
}

export function useMoney(): (minor: number) => string {
  const format = useFormatCurrency();
  const factor = useMinorFactor();
  return (minor) => format(minor / factor);
}
