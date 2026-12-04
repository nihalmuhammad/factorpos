'use client';

// FactorPOS: the edition of this till (KOT or ZATCA) and what it allows, from the
// signed-in tenant. See shared/edition.ts.

import { useAuthStore } from '@/store/auth';
import {
  editionFeatures,
  normalizeEdition,
  type EditionFeatures,
  type FactorposEdition,
} from '@shared/edition';

export function useEdition(): { edition: FactorposEdition } & EditionFeatures {
  const raw = useAuthStore((s) => s.currentTenant?.edition);
  const layout = useAuthStore((s) => s.currentTenant?.kot_till_layout);
  const edition = normalizeEdition(raw);
  const features = editionFeatures(edition);
  // The KOT till layout is on only when the server says so (it always sends the flag);
  // no tenant, or an older server, keeps the standard POS.
  return { edition, ...features, kotTill: features.kotTill && layout === true };
}
