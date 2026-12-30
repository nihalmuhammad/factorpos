/**
 * The product this frontend was built as (shared/edition.ts). The three installers ship
 * separate builds: scripts/build-frontend.cjs passes FACTORPOS_EDITION on. This covers
 * what shows before sign-in (name, colour); what a till may do comes from the server
 * through useEdition().
 */
import { brandText, editionProductName, normalizeEdition } from '@shared/edition';

const BUILD_EDITION = normalizeEdition(process.env.NEXT_PUBLIC_FACTORPOS_EDITION);

export const DUNCH_BUILD = BUILD_EDITION === 'dunch';
export const PRODUCT_NAME = DUNCH_BUILD ? editionProductName('dunch') : 'FactorPOS';
export const PRODUCT_COLOR = DUNCH_BUILD ? '#156b4f' : '#3248FF';

/** Where the terms, privacy and product links go; FactorPOS has its public repository. */
export const PRODUCT_LINKS = DUNCH_BUILD
  ? {
      home: 'https://dunch.app',
      terms: 'https://dunch.app/terms',
      privacy: 'https://dunch.app/privacy',
    }
  : {
      home: 'https://github.com/nihalmuhammad/factorpos#readme',
      terms: 'https://github.com/nihalmuhammad/factorpos/blob/main/LICENSE',
      privacy: 'https://github.com/nihalmuhammad/factorpos#offline-first-by-design',
    };

export function branded(text: string): string {
  return brandText(BUILD_EDITION, text);
}

/** Translations with this build's product name; the shop editions get them untouched. */
export function brandMessages<T>(messages: T): T {
  if (!DUNCH_BUILD) return messages;
  if (typeof messages === 'string') return branded(messages) as T;
  if (Array.isArray(messages)) return messages.map(brandMessages) as T;
  if (messages && typeof messages === 'object') {
    return Object.fromEntries(
      Object.entries(messages).map(([key, value]) => [key, brandMessages(value)]),
    ) as T;
  }
  return messages;
}
