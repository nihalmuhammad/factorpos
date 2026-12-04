import {
  POS_CATEGORY_SORTS,
  POS_ITEM_SORTS,
  isPosCategorySort,
  isPosItemSort,
  type PosCategorySort,
  type PosItemSort,
} from '../../shared/pos-sort';

export {
  POS_CATEGORY_SORTS,
  POS_ITEM_SORTS,
  isPosCategorySort,
  isPosItemSort,
  type PosCategorySort,
  type PosItemSort,
};

/**
 * Falls back to the saved order when a stored value is missing or unrecognised.
 * FactorPOS: a KOT till with its layout on always lists the most sold items first.
 */
export function readPosSortSettings(
  settings: Record<string, string | undefined>,
  mostSoldFirst = false,
): {
  category_sort: PosCategorySort;
  item_sort: PosItemSort;
} {
  const category = settings.pos_category_sort;
  const item = settings.pos_item_sort;
  return {
    category_sort: isPosCategorySort(category) ? category : 'saved',
    item_sort: mostSoldFirst
      ? 'best_sellers'
      : isPosItemSort(item) && item !== 'best_sellers'
        ? item
        : 'saved',
  };
}
