/**
 * FactorPOS editions. One codebase, three products:
 *
 * - `kot`: the token shop. Customer bill is the compact ORDER NOTE (or FloCafe's
 *   classic bill, or an installed/merchant template); the day token is shown on the
 *   order screens; no ZATCA.
 * - `zatca`: the Saudi Phase 2 shop. Customer bill is the ZATCA simplified tax invoice
 *   only (signed, QR tags 1–9, reported); no token on screens; ZATCA settings, review
 *   page and alerts.
 * - `dunch`: Dunch POS, sold with Dunch to other shops. Standard POS layout and bills.
 *   No ZATCA yet: it will follow the shop's country (MUH-187).
 *
 * All print kitchen KOT tickets as FloCafe does. The edition is fixed when the
 * installer is built (`factorposEdition` in the packaged package.json, see
 * main/edition.ts). Each edition is its own app (app ID, data folder, update feed), so a
 * till never changes edition on update. Pure TypeScript, shared by the main process and
 * the frontend.
 */

export const FACTORPOS_EDITIONS = ['kot', 'zatca', 'dunch'] as const;
export type FactorposEdition = (typeof FACTORPOS_EDITIONS)[number];

export function isFactorposEdition(value: unknown): value is FactorposEdition {
  return (FACTORPOS_EDITIONS as readonly unknown[]).includes(value);
}

/** Unknown or missing values are the KOT edition: what every shop ran before editions. */
export function normalizeEdition(value: unknown): FactorposEdition {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : value;
  return isFactorposEdition(text) ? text : 'kot';
}

export interface BillTemplateRef {
  source: 'core' | 'pack' | 'merchant' | null | undefined;
  id: string;
}

/** Whether the customer bill may use this template in this edition. */
export function billTemplateAllowed(edition: FactorposEdition, template: BillTemplateRef): boolean {
  const core = !template.source || template.source === 'core';
  if (edition === 'zatca') return core && template.id === 'saudi';
  return !(core && template.id === 'saudi');
}

/** The bill template a till of this edition uses when none (or a disallowed one) is set. */
export function defaultBillTemplate(edition: FactorposEdition): 'saudi' | 'compact' {
  return edition === 'zatca' ? 'saudi' : 'compact';
}

export interface EditionFeatures {
  /** "TOKEN #n" on the dashboard and order screens. */
  showsOrderToken: boolean;
  /** ZATCA signing, reporting, settings card, review page and alerts. */
  zatca: boolean;
  /**
   * Checkout finishes before printing and skips an empty completion screen;
   * Windows prints reuse the compiled print helper. Both editions: a KOT till exists
   * to get the KOT and bill out fast.
   */
  fastCheckout: boolean;
  /**
   * FactorPOS KOT till layout: name-only coloured product cards, best sellers first,
   * no customer search on the POS, Dine in / Takeaway / Express tabs that stay put
   * after a sale, exact-cash finish. KOT edition only.
   */
  kotTill: boolean;
  /**
   * The FloCafe extras: WhatsApp by QR login, its QR menu, OrderFlow, the RevFlo phone app
   * and More Apps. Off in Dunch POS, where Dunch has its own; the QR login's libraries
   * (GPL) are not in that installer at all (scripts/editions/electron-builder-dunch.cjs).
   */
  floExtras: boolean;
  /** Connecting to a Dunch store, and signing in by PIN only (dunch/pos). */
  dunch: boolean;
}

export function editionFeatures(edition: FactorposEdition): EditionFeatures {
  switch (edition) {
    case 'zatca':
      return {
        showsOrderToken: false,
        zatca: true,
        fastCheckout: true,
        kotTill: false,
        floExtras: true,
        dunch: false,
      };
    case 'dunch':
      return {
        showsOrderToken: true,
        zatca: false,
        fastCheckout: true,
        kotTill: false,
        floExtras: false,
        dunch: true,
      };
    default:
      return {
        showsOrderToken: true,
        zatca: false,
        fastCheckout: true,
        kotTill: true,
        floExtras: true,
        dunch: false,
      };
  }
}

/**
 * FactorPOS: the KOT till layout (EditionFeatures.kotTill) is on for KOT tills unless
 * the owner turned it off (settings `kot_till_layout` = 'off').
 */
export const KOT_TILL_LAYOUT_SETTING = 'kot_till_layout';
export function kotTillLayoutOn(edition: FactorposEdition, setting: unknown): boolean {
  return editionFeatures(edition).kotTill && setting !== 'off';
}

/** Short product name for titles: "FactorPOS", "FactorPOS ZATCA" or "Dunch POS". */
export function editionProductName(edition: FactorposEdition): string {
  if (edition === 'dunch') return 'Dunch POS';
  return edition === 'zatca' ? 'FactorPOS ZATCA' : 'FactorPOS';
}

/**
 * Text written for FactorPOS, with this edition's product name. The sources keep
 * "FactorPOS" (translations, dialogs, receipts); only Dunch POS shows another name, so
 * the shop editions' text never changes.
 */
export function brandText(edition: FactorposEdition, text: string): string {
  return edition === 'dunch' ? text.replaceAll('FactorPOS', 'Dunch POS') : text;
}

/**
 * The page "Sold out" and grey dishes on the POS (main/services/sold-out.ts). Always there in
 * Dunch POS; on the shop tills the owner turns it on (settings `sold_out_page` = 'on').
 */
export const SOLD_OUT_SETTING = 'sold_out_page';

export function soldOutOn(edition: FactorposEdition, setting: unknown): boolean {
  return edition === 'dunch' || setting === 'on';
}
