// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * One menu for the till and the online store. For each dish the till remembers what both sides
 * last agreed on. Where the till's product differs from that, staff changed it: Dunch is told.
 * Where Dunch's dish differs, the owner changed it in the dashboard: the product follows. So
 * nothing is queued, and what changes without internet or a paid plan goes out later by itself.
 */
import { createHash } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { getCurrencyMinorUnitFactor } from '../../../main/countries';
import { generateShortId, getDatabase, getSettingValue, now } from '../../../main/db';
import { upsertSettings } from '../../../main/routes/auth';
import { isSoldOut, setSoldOut } from '../../../main/services/sold-out';
import { getTenantCurrency } from '../../../main/services/refund';
import { getActiveCountryPack, hasConfiguredTaxCategories } from '../../../main/services/tax';
import { callDunch, DunchUnreachable } from './client';
import { readLink } from './link';
import { plain } from './orders';
import { currentPlan } from './plan';

const HOUR_MS = 3600_000;
const REST_MS = 10_000;
const GAP_MS = 2000;
/** Every product is compared after a change here, and now and then in case one was missed. */
const LOOK_MS = 600_000;
const LIMITS = { name: 80, category: 60, description: 300, sizes: 12 };
/** Whether the menu can be changed from here: not while it is still in a Google Sheet. */
const WRITABLE = 'dunch_menu_writable';
/** When this till first had Dunch's menu. Older products of its own don't show online by themselves. */
const STARTED = 'dunch_menu_started';

interface DunchSize {
  itemId: string;
  name: string;
  nameAr: string;
  priceMinor: number | null;
  soldOut: boolean;
}
interface DunchDish {
  id: string;
  categoryId: string;
  name: string;
  nameAr: string;
  description: string;
  descriptionAr: string;
  hidden: boolean;
  changedAt: string | null;
  sizes: DunchSize[];
}
interface DunchCategory {
  id: string;
  name: string;
  nameAr: string;
}

interface Size {
  name?: string;
  price?: number;
  soldOut?: boolean;
}
/** `category` is the till's own id in the till's values, and Dunch's in Dunch's. */
interface Values {
  name?: string;
  description?: string;
  category?: string | null;
  hidden?: boolean;
  sizes: Record<string, Size>;
}
const FIELDS = ['name', 'description', 'category', 'hidden'] as const;
type Field = (typeof FIELDS)[number];

interface Row {
  product_id: string;
  dish_id: string | null;
  hidden: number;
  till: string | null;
  dunch: string | null;
  staff: string;
  changed_at: string | null;
  refused: string;
}
interface Product {
  id: string;
  name: string;
  description: string | null;
  price: number;
  category_id: string | null;
  is_active: number;
  sale_unit: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}
interface Variant {
  id: string;
  name: string;
  price: number;
  is_active: number;
}
interface Change {
  id: string;
  at: string;
  staff: string;
  [field: string]: unknown;
}
interface Pending {
  change: Change;
  done: (answer: any) => void;
  /** Dunch has a later change of the same dish. */
  older: () => void;
  /** Not sent again until someone changes the same thing again. */
  refuse: () => void;
  refused: string;
}

const NOTHING = (): Values => ({ sizes: {} });
const read = (text: string | null): Values => (text ? JSON.parse(text) : NOTHING());
const iso = (time: string) =>
  time.includes('T') ? time : new Date(`${time.replace(' ', 'T')}Z`).toISOString();
const isArabic = (text: string) => /[\u0600-\u06ff]/.test(text);
/** The till has one name for a dish, Dunch one in each language. */
const inItsLanguage = (field: 'name' | 'description', text: string) =>
  isArabic(text) ? { [`${field}Ar`]: text } : { [field]: text };

/** The same change always gets the same id, so sending it again does nothing twice. */
function changeId(...parts: unknown[]): string {
  const hex = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

let latestVersion: string | null = null;
let readVersion: string | null = null;
let readAt = 0;
/** When all products were last compared with what was agreed; 0 after a change at the till. */
let lookedAt = 0;
let revision = Date.now();
/** Another number after Dunch changed something here: the open screens load the dishes again. */
export const menuRevision = () => revision;
export const readMenuAgain = () => {
  readAt = 0;
};

/** From the poll. Answers whether there is a menu to read. */
export function menuNews(version: unknown): boolean {
  latestVersion = String(version ?? 0);
  return latestVersion !== readVersion;
}
export const keepMenuWritable = (writable: unknown) =>
  upsertSettings(getDatabase(), { [WRITABLE]: writable === true ? '1' : '0' });

// ── What the till has ───────────────────────────────────────────────────────

const rows = () => getDatabase().prepare('SELECT * FROM dunch_menu').all() as Row[];
const productOf = (id: string) =>
  getDatabase().prepare('SELECT * FROM products WHERE id = ?').get(id) as Product | undefined;
const variantsOf = (productId: string) =>
  getDatabase()
    .prepare(
      'SELECT id, name, price, is_active FROM product_variants WHERE product_id = ? ORDER BY sort_order, rowid',
    )
    .all(productId) as Variant[];

function save(row: Row, till: Values, dunch: Values | null): void {
  row.till = JSON.stringify(till);
  row.dunch = dunch && JSON.stringify(dunch);
  getDatabase()
    .prepare(
      `INSERT INTO dunch_menu (product_id, dish_id, hidden, till, dunch, staff, changed_at, refused)
       VALUES (@product_id, @dish_id, @hidden, @till, @dunch, @staff, @changed_at, @refused)
       ON CONFLICT(product_id) DO UPDATE SET dish_id = excluded.dish_id, hidden = excluded.hidden,
         till = excluded.till, dunch = excluded.dunch, refused = excluded.refused`,
    )
    .run(row);
}

/** Read again just before a change: staff may have saved the product during a call. */
const rowFor = (productId: string): Row =>
  (getDatabase().prepare('SELECT * FROM dunch_menu WHERE product_id = ?').get(productId) as
    | Row
    | undefined) ?? {
    product_id: productId,
    dish_id: null,
    hidden: 0,
    till: null,
    dunch: null,
    staff: '',
    changed_at: null,
    refused: '[]',
  };

function linkedSizes(productId: string): Map<string, string | null> {
  const links = getDatabase()
    .prepare('SELECT item_id, variant_id FROM dunch_dishes WHERE product_id = ?')
    .all(productId) as { item_id: string; variant_id: string | null }[];
  return new Map(links.map((link) => [link.item_id, link.variant_id]));
}
const linkSize = (itemId: string, productId: string, variantId: string | null) =>
  getDatabase()
    .prepare(
      'INSERT OR REPLACE INTO dunch_dishes (item_id, product_id, variant_id) VALUES (?, ?, ?)',
    )
    .run(itemId, productId, variantId);
const unlinkSize = (itemId: string) =>
  getDatabase().prepare('DELETE FROM dunch_dishes WHERE item_id = ?').run(itemId);

function soldOutHere(product: Product, variant: Variant | null): boolean {
  if (!product.is_active || variant?.is_active === 0) return true;
  return isSoldOut(product.id, variant?.id ?? null);
}

const factor = () => getCurrencyMinorUnitFactor(getTenantCurrency(getDatabase()));
const toMinor = (price: number) => Math.round(price * factor());

function sizeHere(product: Product, variants: Variant[], variantId: string | null): Size | null {
  const variant = variants.find((each) => each.id === variantId) ?? null;
  if (variantId && !variant?.is_active) return null; // taken off: see sizeChanges
  // Staff just gave it sizes: no longer one dish with one price.
  if (!variantId && variants.some((each) => each.is_active)) return null;
  return {
    ...(variant && { name: variant.name }),
    price: toMinor(variant?.price ?? product.price),
    soldOut: soldOutHere(product, variant),
  };
}

function valuesHere(product: Product, row: Row): Values {
  const known = { ...read(row.till).sizes, ...read(row.dunch).sizes };
  const variants = variantsOf(product.id);
  const sizes: Record<string, Size> = {};
  for (const [itemId, variantId] of linkedSizes(product.id)) {
    const size = itemId in known && sizeHere(product, variants, variantId);
    if (size) sizes[itemId] = size;
  }
  return {
    name: product.name,
    description: product.description ?? '',
    category: product.category_id,
    hidden: !!row.hidden,
    sizes,
  };
}

// ── Who changed a product, and when ─────────────────────────────────────────

/** Weighed products, and those the till had before it knew Dunch, don't show online by themselves. */
function hiddenAtFirst(product: Pick<Product, 'created_at' | 'sale_unit'>): boolean {
  const started = getSettingValue(STARTED);
  return !started || iso(product.created_at) <= started || product.sale_unit !== 'each';
}

/** "Show in online store" in the product's form; left out where staff can't choose it here. */
function addOnline(products: (Product & { available_online?: boolean })[]): void {
  if (getSettingValue(WRITABLE) !== '1' || !readLink()) return;
  const known = new Map(rows().map((row) => [row.product_id, row]));
  for (const product of products) {
    const row = known.get(product.id);
    if (row?.dish_id || !hiddenAtFirst(product)) product.available_online = !row?.hidden;
  }
}

/** In front of the till's own product pages; they know nothing about Dunch. */
export const noteMenuChanges =
  (tell: () => void) =>
  (req: Request, res: Response, next: NextFunction): void => {
    const answer = res.json.bind(res);
    if (req.method === 'GET') {
      if (req.path === '/') {
        res.json = (body) => {
          if (Array.isArray(body?.products)) addOnline(body.products);
          return answer(body);
        };
      }
      return next();
    }
    if (req.path.endsWith('/stock')) return next();
    const start = now();
    const online = req.body?.available_online;
    if (typeof online === 'boolean') {
      res.json = (body) => {
        const id = body?.product?.id;
        if (id && res.statusCode < 400) {
          getDatabase()
            .prepare(
              `INSERT INTO dunch_menu (product_id, hidden) VALUES (?, ?)
               ON CONFLICT(product_id) DO UPDATE SET hidden = excluded.hidden`,
            )
            .run(id, online ? 0 : 1);
        }
        return answer(body);
      };
    }
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      try {
        const db = getDatabase();
        const user = db
          .prepare('SELECT name FROM users WHERE id = ?')
          .get((req as any).user?.userId ?? '') as { name: string } | undefined;
        db.prepare(
          `INSERT INTO dunch_menu (product_id, staff, changed_at)
         SELECT id, ?, ? FROM products WHERE updated_at >= ? OR deleted_at >= ?
         ON CONFLICT(product_id) DO UPDATE SET staff = excluded.staff, changed_at = excluded.changed_at`,
        ).run(user?.name ?? '', new Date().toISOString(), start, start);
        lookedAt = 0;
        tell();
      } catch (error) {
        console.error('[Dunch] Noting a menu change failed:', error);
      }
    });
    next();
  };

const changedAt = (row: Row, product: Product) =>
  iso(row.changed_at ?? product.deleted_at ?? product.updated_at);

// ── What Dunch is told ──────────────────────────────────────────────────────

const dunchCategoryOf = (tillId: string | null) =>
  (
    getDatabase()
      .prepare('SELECT category_id FROM dunch_categories WHERE till_category_id = ?')
      .get(tillId) as { category_id: string } | undefined
  )?.category_id;

const added = (refused: string, id: string) =>
  JSON.stringify([...JSON.parse(refused), id].slice(-20));

const refuseIn = (productId: string, id: string) => () => {
  const latest = rowFor(productId);
  latest.refused = added(latest.refused, id);
  save(latest, read(latest.till), latest.dunch ? read(latest.dunch) : null);
  if (!latest.dish_id) unsave(latest);
};

function pendingOf(row: Row): Pending[] {
  const product = productOf(row.product_id);
  if (!product || !row.dish_id || !row.till || !row.dunch) return [];
  const at = changedAt(row, product);
  const base = (...what: unknown[]) => ({
    id: changeId(row.dish_id, at, ...what),
    at,
    staff: row.staff.slice(0, 60),
  });
  /** `agree` notes in the newest row what both sides have now. */
  const pending = (
    change: Change,
    agree: (till: Values, dunch: Values, older: boolean, answer: any) => void,
  ): Pending => {
    const finish = (older: boolean, answer?: any) => {
      const latest = rowFor(row.product_id);
      const till = read(latest.till);
      const dunch = read(latest.dunch);
      agree(till, dunch, older, answer);
      save(latest, till, dunch);
    };
    return {
      change,
      done: (answer) => finish(false, answer),
      older: () => finish(true),
      refuse: refuseIn(row.product_id, change.id),
      refused: row.refused,
    };
  };

  if (product.deleted_at) {
    return [
      {
        change: { ...base('deleted'), dishId: row.dish_id, deleted: true },
        refuse: refuseIn(row.product_id, base('deleted').id),
        refused: row.refused,
        done: () => forget(row.product_id),
        older: () => {
          const db = getDatabase();
          db.prepare('UPDATE products SET deleted_at = NULL WHERE id = ?').run(row.product_id);
          revision += 1;
          save(rowFor(row.product_id), NOTHING(), NOTHING());
        },
      },
    ];
  }

  takeOverSizes(product, read(row.till));
  const here = valuesHere(product, row);
  const agreed = read(row.till);
  const list: Pending[] = [];
  for (const field of FIELDS) {
    const value = here[field];
    if (!(field in agreed) || agreed[field] === value) continue;
    const sent = toSend(field, value, read(row.dunch)[field]);
    if (!sent) continue;
    list.push(
      pending(
        { ...base(field, value), dishId: row.dish_id, ...sent.fields },
        (till, dunch, older) => {
          Object.assign(till, { [field]: value });
          if (older) delete dunch[field];
          else if (sent.dunch === undefined) {
            delete dunch[field];
            readMenuAgain(); // at once, before staff can rename the new category
          } else Object.assign(dunch, { [field]: sent.dunch });
        },
      ),
    );
  }
  for (const [itemId, size] of Object.entries(here.sizes)) {
    const before = agreed.sizes[itemId];
    if (!before) continue;
    for (const field of ['price', 'soldOut'] as const) {
      const value = size[field]!;
      if (before[field] === value || value === 0) continue;
      list.push(
        pending(
          {
            ...base(itemId, field, value),
            itemId,
            ...(field === 'price' ? { priceMinor: value } : { soldOut: value }),
          },
          (till, dunch, older) => {
            till.sizes[itemId] = { ...till.sizes[itemId], [field]: value };
            dunch.sizes[itemId] = { ...dunch.sizes[itemId], [field]: older ? undefined : value };
          },
        ),
      );
    }
  }
  // After the prices: a dish gets another size only when the ones it has are priced.
  return [...list, ...sizeChanges(product, row, base, pending)];
}

/** A size that staff deleted and made again under the same name is still the same size. */
function takeOverSizes(product: Product, agreed: Values): void {
  const variants = variantsOf(product.id);
  const links = linkedSizes(product.id);
  const linked = new Set(links.values());
  for (const [itemId, variantId] of links) {
    if (!variantId || variants.find((each) => each.id === variantId)?.is_active) continue;
    const name = plain(agreed.sizes[itemId]?.name ?? '');
    const again = variants.find(
      (each) => each.is_active && !linked.has(each.id) && plain(each.name) === name,
    );
    if (!again) continue;
    linkSize(itemId, product.id, again.id);
    linked.add(again.id);
  }
}

/** Sizes that staff took off, renamed or added. Dunch wants one thing in each change. */
function sizeChanges(
  product: Product,
  row: Row,
  base: (...what: unknown[]) => Change,
  pending: (
    change: Change,
    agree: (till: Values, dunch: Values, older: boolean, answer: any) => void,
  ) => Pending,
): Pending[] {
  const agreed = read(row.till);
  const theirs = read(row.dunch);
  const variants = variantsOf(product.id).filter((variant) => variant.is_active);
  const links = [...linkedSizes(product.id)].filter(([itemId]) => itemId in theirs.sizes);
  const linked = new Set(links.map(([, variantId]) => variantId));
  const missing = variants.filter((variant) => !linked.has(variant.id));

  /** From one size to several or back: this one goes on as `variant`, or as the dish itself. */
  const becomes = (itemId: string, variant: Variant | null) => {
    const name = (variant?.name ?? '').slice(0, LIMITS.name);
    const names = variant ? inItsLanguage('name', name) : { name: '', nameAr: '' };
    return pending(
      { ...base(itemId, 'becomes', variant?.id, name), itemId, ...names },
      (till, dunch) => {
        linkSize(itemId, product.id, variant?.id ?? null);
        till.sizes[itemId] = { ...dunch.sizes[itemId], name: variant?.name ?? '' };
        dunch.sizes[itemId] = { ...dunch.sizes[itemId], name };
      },
    );
  };
  if (!variants.length) {
    if (links.length && !linked.has(null)) return [becomes(links[0][0], null)];
  } else {
    const one = links.find(([, variantId]) => variantId === null);
    if (one && missing.length) return [becomes(one[0], missing[0])]; // the others in the next round
  }

  const kept = ([, variantId]: [string, string | null]) =>
    variantId ? variants.some((variant) => variant.id === variantId) : !variants.length;
  const list: Pending[] = [];
  if (links.some(kept)) {
    for (const [itemId, variantId] of links.filter((link) => !kept(link))) {
      list.push(
        pending({ ...base(itemId, 'deleted'), itemId, deleted: true }, (till, dunch, older) => {
          delete till.sizes[itemId];
          if (older) {
            dunch.sizes[itemId] = {};
            getDatabase()
              .prepare('UPDATE product_variants SET is_active = 1 WHERE id = ?')
              .run(variantId);
            revision += 1;
          } else {
            delete dunch.sizes[itemId];
            unlinkSize(itemId);
          }
        }),
      );
    }
  }

  const renamed = links.flatMap(([itemId, variantId]) => {
    const variant = variants.find((each) => each.id === variantId);
    const before = agreed.sizes[itemId]?.name;
    return variant && before !== undefined && before !== variant.name ? [{ itemId, variant }] : [];
  });
  // Two sizes that swap names would be in each other's way, so the old names are cleared first.
  for (const { itemId } of renamed) {
    const old = theirs.sizes[itemId]?.name ?? '';
    const wanted = renamed.some(
      (each) => each.itemId !== itemId && plain(each.variant.name) === plain(old),
    );
    if (!wanted) continue;
    const name = `${old.slice(0, LIMITS.name - 4)} (2)`;
    const change = { ...base(itemId, 'for now', name), itemId, ...inItsLanguage('name', name) };
    list.push(pending(change, () => undefined));
  }
  for (const { itemId, variant } of renamed) {
    const { fields, dunch: shown } = toSend('name', variant.name, theirs.sizes[itemId]?.name)!;
    list.push(
      pending(
        { ...base(itemId, 'name', variant.name), itemId, ...fields },
        (till, dunch, older) => {
          till.sizes[itemId] = { ...till.sizes[itemId], name: variant.name };
          dunch.sizes[itemId] = {
            ...dunch.sizes[itemId],
            name: older ? undefined : (shown as string),
          };
        },
      ),
    );
  }

  for (const variant of missing) {
    const priceMinor = toMinor(variant.price);
    if (!priceMinor) continue;
    const name = variant.name.slice(0, LIMITS.name);
    const soldOut = soldOutHere(product, variant);
    list.push(
      pending(
        {
          ...base('addSize', variant.id),
          dishId: row.dish_id,
          addSize: { ...inItsLanguage('name', name), priceMinor, soldOut },
        },
        (till, dunch, older, answer) => {
          if (older) return; // the owner changed this dish later: see what it has now
          const itemId = answer.itemIds[0];
          linkSize(itemId, product.id, variant.id);
          till.sizes[itemId] = { name: variant.name, price: priceMinor, soldOut };
          dunch.sizes[itemId] = { name, price: priceMinor, soldOut };
        },
      ),
    );
  }
  return list;
}

function renamedCategories(): Pending[] {
  const db = getDatabase();
  const list = db
    .prepare(
      `SELECT d.category_id AS id, d.name AS shown, d.refused, c.name, c.updated_at FROM dunch_categories d
       JOIN categories c ON c.id = d.till_category_id AND c.deleted_at IS NULL
       WHERE c.name <> d.till_name`,
    )
    .all() as { id: string; shown: string; refused: string; name: string; updated_at: string }[];
  return list.map(({ id, shown, refused, name, updated_at }) => {
    const at = iso(updated_at);
    const { fields, dunch } = toSend('name', name.slice(0, LIMITS.category), shown)!;
    const change = { id: changeId(id, at, name), at, staff: '', categoryId: id, ...fields };
    const agree = (now: unknown) =>
      db
        .prepare('UPDATE dunch_categories SET till_name = ?, name = ? WHERE category_id = ?')
        .run(name, now, id);
    return {
      change,
      done: () => agree(dunch),
      older: () => agree(''),
      refuse: () =>
        db
          .prepare('UPDATE dunch_categories SET refused = ? WHERE category_id = ?')
          .run(added(refused, change.id), id),
      refused,
    };
  });
}

/** What to send for a changed field, and how Dunch's own menu will show it. */
function toSend(
  field: Field,
  value: unknown,
  before: unknown,
): { fields: object; dunch: unknown } | null {
  if (field === 'category') {
    const id = dunchCategoryOf(value as string | null);
    if (id) return { fields: { categoryId: id }, dunch: id };
    const own = getDatabase()
      .prepare('SELECT name FROM categories WHERE id = ? AND deleted_at IS NULL')
      .get(value) as { name: string } | undefined;
    if (!own) return null; // every dish of Dunch's has a category, so it stays in its last one
    // Its id comes with the next menu.
    const category = inItsLanguage('name', own.name.slice(0, LIMITS.category));
    return { fields: { category }, dunch: undefined };
  }
  if (field === 'hidden') return { fields: { hidden: value }, dunch: value };
  const text = (value as string).slice(0, LIMITS[field]);
  const fields =
    field === 'description' && !text
      ? { description: '', descriptionAr: '' }
      : inItsLanguage(field, text);
  // Dunch shows the English text here if there is one, and an Arabic one doesn't replace it.
  const stays = isArabic(text) && !!before && !isArabic(before as string);
  return { fields, dunch: stays ? before : text };
}

function newDishes(): Pending[] {
  const db = getDatabase();
  const products = db
    .prepare(
      `SELECT p.* FROM products p LEFT JOIN dunch_menu m ON m.product_id = p.id
       WHERE m.dish_id IS NULL AND p.deleted_at IS NULL AND p.is_active = 1`,
    )
    .all() as Product[];
  return products.flatMap((product) => {
    const row = rowFor(product.id);
    const variants = variantsOf(product.id).filter((variant) => variant.is_active);
    if (variants.length > LIMITS.sizes) return [];
    const hidden = !!row.hidden || hiddenAtFirst(product);
    const category = db
      .prepare('SELECT name FROM categories WHERE id = ? AND deleted_at IS NULL')
      .get(product.category_id) as { name: string } | undefined;
    const categoryId = dunchCategoryOf(product.category_id);
    const own = [null, ...variants].slice(variants.length ? 1 : 0);
    const sizes = own.map((variant) => ({
      ...inItsLanguage('name', (variant?.name ?? '').slice(0, LIMITS.name)),
      priceMinor: toMinor(variant?.price ?? product.price) || null,
      soldOut: soldOutHere(product, variant),
    }));
    const at = changedAt(row, product);
    const newDish = {
      ...inItsLanguage('name', product.name.slice(0, LIMITS.name)),
      ...inItsLanguage('description', (product.description ?? '').slice(0, LIMITS.description)),
      ...(categoryId
        ? { categoryId }
        : {
            category: inItsLanguage('name', (category?.name ?? 'Other').slice(0, LIMITS.category)),
          }),
      hidden,
      sizes,
    };
    const id = changeId('new', product.id, at);
    return {
      change: { id, at, staff: row.staff.slice(0, 60), newDish },
      refuse: refuseIn(product.id, id),
      refused: row.refused,
      done: ({ dishId, itemIds }: { dishId: string; itemIds: string[] }) => {
        const agreed: Values = {
          name: product.name,
          description: product.description ?? '',
          category: product.category_id,
          hidden,
          sizes: {},
        };
        own.forEach((variant, index) => {
          linkSize(itemIds[index], product.id, variant?.id ?? null);
          const { priceMinor, soldOut } = sizes[index];
          agreed.sizes[itemIds[index]] = {
            ...(variant && { name: variant.name }),
            price: priceMinor ?? 0,
            soldOut,
          };
        });
        // Dunch's own values are taken over from the next menu, without changing anything here.
        save({ ...rowFor(product.id), dish_id: dishId, hidden: hidden ? 1 : 0 }, agreed, null);
      },
      older: () => {},
    };
  });
}

async function send(key: string, list: Pending[]): Promise<void> {
  const answer = await callDunch('/menu', {
    key,
    body: { changes: list.map((each) => each.change) },
    timeoutMs: 30_000,
  });
  if (!answer.ok) throw new DunchUnreachable(200, answer.problem || 'refused');
  const results = new Map<string, any>((answer.results ?? []).map((each: any) => [each.id, each]));
  if (list.every(({ change }) => results.get(change.id)?.problem === 'not_allowed')) {
    throw new DunchUnreachable(200, 'not_allowed'); // stopped or a Google Sheet since the last poll
  }
  getDatabase().transaction(() => {
    for (const { change, done, older, refuse } of list) {
      const result = results.get(change.id);
      if (!result || result.problem === 'not_allowed') continue; // stays for the next round
      if (result.ok) {
        done(result);
        continue;
      }
      readMenuAgain();
      if (result.problem === 'older') {
        older();
        continue;
      }
      // Not sent again until someone changes the product again.
      console.warn(`[Dunch] A menu change was refused: ${result.problem}`);
      refuse();
    }
  })();
}

/** A product Dunch refused as a new dish has nothing agreed. */
const unsave = (row: Row) =>
  getDatabase()
    .prepare('UPDATE dunch_menu SET till = NULL, dunch = NULL WHERE product_id = ?')
    .run(row.product_id);

const notRefused = ({ refused, change }: Pending) => !JSON.parse(refused).includes(change.id);

// ── What Dunch has ──────────────────────────────────────────────────────────

function forget(productId: string): void {
  const db = getDatabase();
  db.prepare('DELETE FROM dunch_menu WHERE product_id = ?').run(productId);
  db.prepare('DELETE FROM dunch_dishes WHERE product_id = ?').run(productId);
}

/** The till's category for one of Dunch's: linked before, else with the same name, else a new one. */
function categoryHere({ id, name, nameAr }: DunchCategory): string {
  const db = getDatabase();
  const linked = db
    .prepare(
      `SELECT c.id, c.name, d.name AS known, d.till_name AS agreed, d.refused FROM dunch_categories d
       JOIN categories c ON c.id = d.till_category_id AND c.deleted_at IS NULL WHERE d.category_id = ?`,
    )
    .get(id) as
    | { id: string; name: string; known: string; agreed: string; refused: string }
    | undefined;
  const all = db
    .prepare('SELECT id, name, parent_id FROM categories WHERE deleted_at IS NULL')
    .all() as { id: string; name: string; parent_id: string | null }[];
  const wanted = new Set([name, nameAr].filter(Boolean).map(plain));
  const same = all.filter((each) => wanted.has(plain(each.name)));
  let tillId = linked?.id ?? (same.find((each) => !each.parent_id) ?? same[0])?.id;
  if (!tillId) {
    tillId = generateShortId('categories');
    db.prepare(
      `INSERT INTO categories (id, name, slug, sort_order, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)`,
    ).run(tillId, name || nameAr, `dunch-${tillId}`, all.length, now(), now());
  } else if (linked && linked.known !== name && linked.name === linked.agreed && !same.length) {
    db.prepare('UPDATE categories SET name = ?, updated_at = ? WHERE id = ?').run(
      name,
      now(),
      tillId,
    );
    revision += 1;
  }
  const mine = db.prepare('SELECT name FROM categories WHERE id = ?').get(tillId) as {
    name: string;
  };
  // A new name that staff gave it stays, until Dunch has it too.
  const waits = linked && linked.name !== linked.agreed;
  db.prepare(
    `INSERT OR REPLACE INTO dunch_categories (category_id, till_category_id, name, till_name, refused)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, tillId, name, waits ? linked.agreed : mine.name, linked?.refused ?? '[]');
  return tillId;
}

function createProduct(dish: DunchDish): string {
  const pack = getActiveCountryPack(getSettingValue('country') || '');
  const taxed = hasConfiguredTaxCategories(pack, getSettingValue('business_type') || 'restaurant');
  const id = generateShortId('products');
  getDatabase()
    .prepare(
      `INSERT INTO products (id, name, price, tax_category_id, tax_behavior, cb_percent, tags, low_stock_threshold, created_at, updated_at)
       VALUES (?, ?, 0, ?, 'country_default', NULL, '[]', 0, ?, ?)`,
    )
    .run(id, dish.name || dish.nameAr, taxed ? pack.defaultCategories.product : null, now(), now());
  return id;
}

/** The product a new dish of Dunch's already is: linked by an order, or the only one with its name. */
function sameProduct(dish: DunchDish, taken: Set<string>): string | null {
  const db = getDatabase();
  const free = (id: string) => !taken.has(id) && !!productOf(id) && !productOf(id)!.deleted_at;
  const linked = db.prepare('SELECT product_id FROM dunch_dishes WHERE item_id = ?');
  for (const { itemId } of dish.sizes) {
    const id = (linked.get(itemId) as { product_id: string } | undefined)?.product_id;
    if (id && free(id)) return id;
  }
  const wanted = new Set([dish.name, dish.nameAr].filter(Boolean).map(plain));
  const same = (
    db.prepare('SELECT id, name FROM products WHERE deleted_at IS NULL').all() as Product[]
  ).filter(({ id, name }) => wanted.has(plain(name)) && !taken.has(id));
  return same.length === 1 ? same[0].id : null;
}

/** Each size of the dish gets a size of the product; one size is the product itself. */
function linkSizes(product: Product, dish: DunchDish): void {
  const db = getDatabase();
  const priced = dish.sizes.filter((size) => size.priceMinor !== null);
  const links = linkedSizes(product.id);
  const used = new Set<string>();
  for (const [index, size] of priced.entries()) {
    const variants = variantsOf(product.id);
    const link = links.get(size.itemId);
    if (link && variants.some((variant) => variant.id === link)) {
      used.add(link);
      continue;
    }
    const plainDish = !variants.some((variant) => variant.is_active);
    // Staff went back to one size: Dunch is told to take the others off.
    const back = link === null && priced.every((each) => links.has(each.itemId));
    if (plainDish && (priced.length === 1 || back)) {
      linkSize(size.itemId, product.id, null);
      continue;
    }
    const names = new Set([size.name, size.nameAr].filter(Boolean).map(plain));
    const same = variants.find((each) => names.has(plain(each.name)) && !used.has(each.id));
    if (!same && priced.length === 1) {
      linkSize(size.itemId, product.id, null); // staff gave it sizes: Dunch gets them next
      continue;
    }
    const variantId = same?.id ?? generateShortId('product_variants');
    if (!same) {
      db.prepare(
        `INSERT INTO product_variants (id, product_id, name, price, is_active, sort_order, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?)`,
      ).run(
        variantId,
        product.id,
        size.name || size.nameAr || 'Regular',
        size.priceMinor! / factor(),
        index,
        now(),
        now(),
      );
      revision += 1;
    } else if (!same.is_active) {
      db.prepare('UPDATE product_variants SET is_active = 1 WHERE id = ?').run(same.id);
      revision += 1;
    }
    used.add(variantId);
    linkSize(size.itemId, product.id, variantId);
  }
}

function dropSizes(product: Product, dish: DunchDish, till: Values, dunch: Values): void {
  const db = getDatabase();
  const present = new Set(dish.sizes.map((size) => size.itemId));
  const links = linkedSizes(product.id);
  const kept = new Set([...links].filter(([itemId]) => present.has(itemId)).map(([, id]) => id));
  for (const itemId of new Set([...Object.keys(till.sizes), ...Object.keys(dunch.sizes)])) {
    if (present.has(itemId)) continue;
    delete till.sizes[itemId];
    delete dunch.sizes[itemId];
    const variantId = links.get(itemId);
    unlinkSize(itemId);
    if (!variantId || kept.has(variantId)) continue;
    db.prepare('UPDATE product_variants SET is_active = 0, updated_at = ? WHERE id = ?').run(
      now(),
      variantId,
    );
    revision += 1;
  }
}

/** Brings one product up to date. What staff changed and Dunch doesn't know yet stays. */
function follow(row: Row, dish: DunchDish, categoryId: () => string, writable: boolean): void {
  const db = getDatabase();
  const product = productOf(row.product_id)!;
  const first = !row.till;
  const adopt = !first && !row.dunch;
  linkSizes(product, dish);
  const theirs: Values = {
    name: dish.name || dish.nameAr,
    description: dish.description || dish.descriptionAr,
    category: dish.categoryId,
    hidden: dish.hidden,
    sizes: {},
  };
  for (const { itemId, name, nameAr, priceMinor, soldOut } of dish.sizes) {
    if (priceMinor === null) continue;
    theirs.sizes[itemId] = { name: name || nameAr, price: priceMinor, soldOut };
  }
  const translated = (field: Field) => (field === 'category' ? categoryId() : theirs[field]);

  let till = read(row.till);
  let dunch = read(row.dunch);
  if (first) row.hidden = dish.hidden ? 1 : 0;
  if (adopt) {
    dunch = structuredClone(theirs);
  } else if (first && dish.changedAt && changedAt(row, product) > iso(dish.changedAt)) {
    // The first time both have this dish, and the till's is the newer one: Dunch follows.
    till = structuredClone(theirs);
    till.category = categoryId();
    dunch = structuredClone(theirs);
  }
  if (first && [dish.name, dish.nameAr].map(plain).includes(plain(product.name))) {
    // The same name in one of the languages: the till keeps how it writes it.
    till.name = product.name;
    dunch.name = theirs.name;
  }
  dropSizes(product, dish, till, dunch);
  save(row, till, dunch);

  const settle = <T>(
    before: T | undefined,
    here: T,
    known: unknown,
    wanted: unknown,
    apply: () => T,
  ): { till: T; dunch: unknown } | null => {
    if (known === wanted) return null;
    if (writable && before !== undefined && before !== here) return null; // still to be sent
    return { till: apply(), dunch: wanted };
  };
  const set = (fields: Record<string, unknown>) => {
    const names = Object.keys(fields);
    db.prepare(
      `UPDATE products SET ${names.map((name) => `${name} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
    ).run(...Object.values(fields), now(), product.id);
    revision += 1;
  };

  // The dish's own size links were just made: count them as known from here on.
  for (const itemId of Object.keys(theirs.sizes)) dunch.sizes[itemId] ??= {};
  row.dunch = JSON.stringify(dunch);
  const here = valuesHere(product, row);
  for (const field of FIELDS) {
    const settled = settle<unknown>(till[field], here[field], dunch[field], theirs[field], () => {
      const wanted = translated(field);
      if (here[field] === wanted) return wanted;
      if (field === 'hidden') row.hidden = wanted ? 1 : 0;
      else set({ [field === 'category' ? 'category_id' : field]: wanted });
      return wanted;
    });
    if (settled) {
      Object.assign(till, { [field]: settled.till });
      Object.assign(dunch, { [field]: settled.dunch });
    }
  }

  const links = linkedSizes(product.id);
  for (const [itemId, size] of Object.entries(theirs.sizes)) {
    const mine = here.sizes[itemId];
    if (!mine) continue;
    const variantId = links.get(itemId) ?? null;
    const agreed = (till.sizes[itemId] ??= {});
    const known = (dunch.sizes[itemId] ??= {});
    const price = settle(agreed.price, mine.price!, known.price, size.price, () => {
      if (mine.price !== size.price) {
        const value = size.price! / factor();
        if (!variantId) set({ price: value });
        else {
          db.prepare('UPDATE product_variants SET price = ?, updated_at = ? WHERE id = ?').run(
            value,
            now(),
            variantId,
          );
          revision += 1;
        }
      }
      return size.price!;
    });
    if (price) {
      agreed.price = price.till;
      known.price = price.dunch as number;
    }
    const soldOut = settle(agreed.soldOut, mine.soldOut!, known.soldOut, size.soldOut, () => {
      setSoldOut(product.id, variantId, size.soldOut!);
      const variant = variantsOf(product.id).find((each) => each.id === variantId) ?? null;
      if (mine.soldOut !== size.soldOut) revision += 1;
      return soldOutHere(product, variant); // a dish switched off here stays off
    });
    if (soldOut) {
      agreed.soldOut = soldOut.till;
      known.soldOut = soldOut.dunch as boolean;
    }
    const both = dish.sizes.find((each) => each.itemId === itemId)!;
    if (!variantId) {
      known.name = size.name;
    } else if (
      agreed.name === undefined &&
      (!size.name || [both.name, both.nameAr].map(plain).includes(plain(mine.name!)))
    ) {
      agreed.name = mine.name;
      known.name = size.name;
    } else {
      const name = settle(agreed.name, mine.name!, known.name, size.name, () => {
        if (!size.name || size.name === mine.name) return mine.name!;
        db.prepare('UPDATE product_variants SET name = ?, updated_at = ? WHERE id = ?').run(
          size.name,
          now(),
          variantId,
        );
        revision += 1;
        return size.name;
      });
      if (name) {
        agreed.name = name.till;
        known.name = name.dunch as string;
      }
    }
  }
  const lowest = db
    .prepare(
      'SELECT MIN(price) AS price FROM product_variants WHERE product_id = ? AND is_active = 1',
    )
    .get(product.id) as { price: number | null };
  if (lowest.price !== null && lowest.price !== productOf(product.id)!.price) {
    set({ price: lowest.price });
  }
  save(row, till, dunch);
}

/** A dish the owner deleted. One that other products take their stock from is only switched off. */
function remove(row: Row): void {
  const db = getDatabase();
  const needed = db
    .prepare(
      `SELECT 1 FROM products WHERE inventory_product_id = @id AND deleted_at IS NULL
       UNION ALL SELECT 1 FROM product_variants v JOIN products p ON p.id = v.product_id
         WHERE v.inventory_product_id = @id AND v.is_active = 1 AND p.deleted_at IS NULL`,
    )
    .get({ id: row.product_id });
  db.prepare(
    needed
      ? 'UPDATE products SET is_active = 0, updated_at = ? WHERE id = ?'
      : 'UPDATE products SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL',
  ).run(now(), row.product_id);
  forget(row.product_id);
  revision += 1;
}

export function takeMenu(
  categories: DunchCategory[],
  dishes: DunchDish[],
  writable: boolean,
): void {
  const db = getDatabase();
  db.transaction(() => {
    const byId = new Map(categories.map((each) => [each.id, each]));
    const here = new Map<string, string>();
    const categoryId = (id: string) => {
      if (!here.has(id)) here.set(id, categoryHere(byId.get(id)!));
      return here.get(id)!;
    };
    // The known ones can have a new name. A new one is only made for a dish that goes into it.
    const known = db.prepare(
      'SELECT category_id AS id, till_category_id AS till FROM dunch_categories',
    );
    for (const { id, till } of known.all() as { id: string; till: string }[]) {
      const live = db.prepare('SELECT 1 FROM categories WHERE id = ? AND deleted_at IS NULL');
      if (!byId.has(id)) db.prepare('DELETE FROM dunch_categories WHERE category_id = ?').run(id);
      else if (live.get(till)) categoryId(id);
    }
    const present = new Set(dishes.map((dish) => dish.id));
    const linked = rows().filter((row) => row.dish_id);
    const byDish = new Map(linked.map((row) => [row.dish_id!, row]));
    const taken = new Set(
      linked.filter((row) => present.has(row.dish_id!)).map((row) => row.product_id),
    );
    for (const dish of dishes) {
      let row = byDish.get(dish.id);
      if (!row) {
        if (!dish.sizes.some((size) => size.priceMinor !== null)) continue; // nothing to charge
        const same = sameProduct(dish, taken);
        if (!same) revision += 1;
        row = rowFor(same ?? createProduct(dish));
        row.dish_id = dish.id;
        // One made just now has nothing of its own yet, whatever its time says.
        if (!same) row.till = JSON.stringify(NOTHING());
        if (!same) row.dunch = JSON.stringify(NOTHING());
        taken.add(row.product_id);
      }
      const product = productOf(row.product_id);
      if (!product || product.deleted_at || !byId.has(dish.categoryId)) continue; // deleted here: Dunch will hear
      follow(row, dish, () => categoryId(dish.categoryId), writable);
    }
    // An empty list is more likely a mistake than a shop without dishes.
    if (!writable || !dishes.length) return;
    for (const row of linked) if (!taken.has(row.product_id)) remove(row);
  })();
}

// ── One round ───────────────────────────────────────────────────────────────

export async function syncMenu(link: { key: string }): Promise<number> {
  if (currentPlan().state === 'stopped' || latestVersion === null) return REST_MS;
  const known = getSettingValue(WRITABLE);
  if (!known) return REST_MS; // comes with the shop's details
  const { store } = readLink()!;
  if (store.currency && store.currency !== getTenantCurrency(getDatabase())) return REST_MS;
  const writable = known === '1';

  if (writable && Date.now() - lookedAt > LOOK_MS) {
    lookedAt = Date.now();
    const changed = [...renamedCategories(), ...rows().flatMap(pendingOf)].filter(notRefused);
    if (changed.length) {
      lookedAt = 0; // look again after these, also when sending them fails
      await send(link.key, changed.slice(0, 100));
      if (changed.length > 100) return GAP_MS;
    }
  }
  const age = Date.now() - readAt;
  if (latestVersion !== readVersion || age > (writable ? 24 : 1) * HOUR_MS) {
    const answer = await callDunch('/menu', { key: link.key, timeoutMs: 30_000 });
    if (!answer.ok) throw new DunchUnreachable(200, answer.problem || 'refused');
    if (readLink()?.key !== link.key) return 0;
    takeMenu(answer.categories, answer.dishes, writable);
    lookedAt = 0; // a dish both had already may be newer here
    readVersion = latestVersion = String(answer.menuVersion);
    readAt = Date.now();
    if (!getSettingValue(STARTED)) {
      upsertSettings(getDatabase(), { [STARTED]: new Date().toISOString() });
    }
  }
  if (writable) {
    const added = newDishes().filter(notRefused);
    if (added.length) {
      await send(link.key, added.slice(0, 20));
      readMenuAgain();
      return GAP_MS;
    }
  }
  return REST_MS;
}

/** After connecting again. */
export function restartMenu(): void {
  latestVersion = null;
  readVersion = null;
  readAt = 0;
  lookedAt = 0;
}
