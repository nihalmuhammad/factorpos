'use client';

// FactorPOS: quantity sold per product over the last 30 days, for the POS
// "most sold first" order. The last ranking is kept on this till so the menu
// opens already sorted; it is refreshed on open and every 10 minutes. A failed
// fetch keeps the last ranking (or the saved order when there is none).

import { useEffect, useState } from 'react';
import api from '@/lib/api';

const REFRESH_MS = 10 * 60 * 1000;
export const SALES_RANK_STORAGE_KEY = 'factorpos_sales_rank';

function readStoredRank(): Record<string, number> | null {
  if (typeof window === 'undefined') return null;
  try {
    const parsed = JSON.parse(window.localStorage.getItem(SALES_RANK_STORAGE_KEY) || 'null');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function useSalesRank(enabled: boolean): Readonly<Record<string, number>> | null {
  // The last ranking saved on this till, read once, so the menu opens sorted.
  const [sold, setSold] = useState<Record<string, number> | null>(readStoredRank);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = () => {
      api
        .get('/products/sales-rank')
        .then(({ data }) => {
          if (cancelled || !data || typeof data.sold !== 'object' || !data.sold) return;
          setSold(data.sold);
          try {
            window.localStorage.setItem(SALES_RANK_STORAGE_KEY, JSON.stringify(data.sold));
          } catch {
            // Storage full or blocked: the ranking still applies until the next reload.
          }
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [enabled]);

  return enabled ? sold : null;
}
