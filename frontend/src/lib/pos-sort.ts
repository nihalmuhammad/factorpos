import type { Category, Product } from '@/lib/types';
import {
  POS_CATEGORY_SORTS,
  POS_ITEM_SORTS,
  POS_ITEM_SORT_CHOICES,
  isPosCategorySort,
  isPosItemSort,
  type PosCategorySort,
  type PosItemSort,
} from '../../../shared/pos-sort';

export {
  POS_CATEGORY_SORTS,
  POS_ITEM_SORTS,
  POS_ITEM_SORT_CHOICES,
  isPosCategorySort,
  isPosItemSort,
  type PosCategorySort,
  type PosItemSort,
};

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** `saved` keeps the order the API returned (sort_order, then name). */
export function sortCategories(categories: Category[], sort: PosCategorySort): Category[] {
  if (sort !== 'name') return categories;
  return [...categories].sort((a, b) => nameCollator.compare(a.name, b.name));
}

/**
 * `best_sellers` (FactorPOS) ranks by quantity sold in the last 30 days; ties and
 * unsold items keep the saved order. Without sales data it is the saved order.
 */
export function sortProducts(
  products: Product[],
  sort: PosItemSort,
  sold?: Readonly<Record<string, number>> | null,
): Product[] {
  if (sort === 'saved') return products;
  if (sort === 'best_sellers') {
    if (!sold) return products;
    return products
      .map((product, index) => ({ product, index, qty: sold[String(product.id)] ?? 0 }))
      .sort((a, b) => b.qty - a.qty || a.index - b.index)
      .map((entry) => entry.product);
  }
  const sorted = [...products];
  if (sort === 'name') return sorted.sort((a, b) => nameCollator.compare(a.name, b.name));
  const direction = sort === 'price_asc' ? 1 : -1;
  return sorted.sort(
    (a, b) =>
      direction * (Number(a.price) - Number(b.price)) || nameCollator.compare(a.name, b.name),
  );
}
