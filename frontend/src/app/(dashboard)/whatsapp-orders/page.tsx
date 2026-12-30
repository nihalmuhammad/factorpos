'use client';

import { lazy, Suspense } from 'react';

// Dunch POS only; the shop builds leave the screen out and never open this page.
const WhatsAppOrders =
  process.env.NEXT_PUBLIC_FACTORPOS_EDITION === 'dunch'
    ? lazy(() => import('@dunch/pos/ui/WhatsAppOrders'))
    : null;

export default function WhatsAppOrdersPage() {
  return (
    WhatsAppOrders && (
      <Suspense>
        <WhatsAppOrders />
      </Suspense>
    )
  );
}
