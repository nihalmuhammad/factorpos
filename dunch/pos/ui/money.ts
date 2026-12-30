// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { getCurrencyFractionDigits } from '@countries';
import { useAuthStore } from '@/store/auth';

/** Dunch counts money in the smallest unit (6100 is 61.00). */
export function useMoney(): (minor: number) => string {
  const format = useFormatCurrency();
  const currency = useAuthStore((s) => s.currentTenant?.currency ?? '');
  const factor = 10 ** getCurrencyFractionDigits(currency);
  return (minor) => format(minor / factor);
}
