'use client';

import { lazy, Suspense } from 'react';

// Dunch POS only; the shop builds leave the screen out and never open this page.
const DriverReconciliation =
  process.env.NEXT_PUBLIC_FACTORPOS_EDITION === 'dunch'
    ? lazy(() => import('@dunch/pos/ui/DriverReconciliation'))
    : null;

export default function DriverReconciliationPage() {
  return (
    DriverReconciliation && (
      <Suspense>
        <DriverReconciliation />
      </Suspense>
    )
  );
}
