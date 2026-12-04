'use client';

// FactorPOS: quantity sold per product over the last 30 days, for the POS
// "best sellers" order. Refreshed every 10 minutes; a failed fetch keeps the
// last ranking (or the saved order when there is none).

import { useEffect, useState } from 'react';
import api from '@/lib/api';

const REFRESH_MS = 10 * 60 * 1000;

export function useSalesRank(enabled: boolean): Readonly<Record<string, number>> | null {
  const [sold, setSold] = useState<Record<string, number> | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const load = () => {
      api
        .get('/products/sales-rank')
        .then(({ data }) => {
          if (!cancelled && data && typeof data.sold === 'object' && data.sold) setSold(data.sold);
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

  return sold;
}
