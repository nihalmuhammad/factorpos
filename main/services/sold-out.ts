// FactorPOS: dishes and sizes that are sold out for now. They stay on the POS, in grey, until
// staff bring them back. "Active" in Products is for dishes the shop stops selling.
import { getDatabase, getSettingValue, now } from '../db';
import { currentEdition } from '../edition';
import { SOLD_OUT_SETTING, soldOutOn } from '../../shared/edition';

interface SoldOutProduct {
  id: string;
  sold_out?: boolean;
  variants?: { id: string; is_active: unknown; sold_out?: boolean }[] | null;
}

const isOn = () => soldOutOn(currentEdition(), getSettingValue(SOLD_OUT_SETTING));

export function isSoldOut(productId: string, variantId: string | null): boolean {
  return !!getDatabase()
    .prepare('SELECT 1 FROM sold_out WHERE product_id = ? AND variant_id = ?')
    .get(productId, variantId ?? '');
}

export function setSoldOut(productId: string, variantId: string | null, soldOut: boolean): void {
  getDatabase()
    .prepare(
      soldOut
        ? 'INSERT OR IGNORE INTO sold_out (product_id, variant_id) VALUES (?, ?)'
        : 'DELETE FROM sold_out WHERE product_id = ? AND variant_id = ?',
    )
    .run(productId, variantId ?? '');
}

/**
 * What staff switch: one size, or the whole dish with all its sizes. False when there is no
 * such dish or size.
 */
export function changeSoldOut(
  productId: string,
  variantId: string | null,
  soldOut: boolean,
): boolean {
  const db = getDatabase();
  return db.transaction(() => {
    const product = db
      .prepare('SELECT 1 FROM products WHERE id = ? AND deleted_at IS NULL')
      .get(productId);
    const sizes = (
      db
        .prepare('SELECT id FROM product_variants WHERE product_id = ? AND is_active = 1')
        .all(productId) as { id: string }[]
    ).map((size) => size.id);
    if (!product || (variantId && !sizes.includes(variantId))) return false;
    const chosen = variantId ? [variantId] : sizes.length ? sizes : [null];
    for (const id of chosen) setSoldOut(productId, id, soldOut);
    // As with every change of a product, so that Dunch POS tells the online store.
    db.prepare('UPDATE products SET updated_at = ? WHERE id = ?').run(now(), productId);
    return true;
  })();
}

/** Adds `sold_out` for the screens. A dish is sold out when all its sizes are. */
export function markSoldOut(products: SoldOutProduct[]): void {
  if (!isOn()) return;
  const rows = getDatabase().prepare('SELECT product_id, variant_id FROM sold_out').all() as {
    product_id: string;
    variant_id: string;
  }[];
  const keys = new Set(rows.map((row) => `${row.product_id}/${row.variant_id}`));
  for (const product of products) {
    for (const size of product.variants ?? []) {
      size.sold_out = keys.has(`${product.id}/${size.id}`);
    }
    const sizes = (product.variants ?? []).filter((size) => size.is_active);
    product.sold_out = sizes.length
      ? sizes.every((size) => size.sold_out)
      : keys.has(`${product.id}/`);
  }
}
