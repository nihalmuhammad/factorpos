export const POS_CATEGORY_SORTS = ['saved', 'name'] as const;
// 'best_sellers' is FactorPOS: most sold in the last SALES_RANK_DAYS days first.
export const POS_ITEM_SORTS = ['saved', 'name', 'price_asc', 'price_desc', 'best_sellers'] as const;
export const SALES_RANK_DAYS = 30;

export type PosCategorySort = (typeof POS_CATEGORY_SORTS)[number];
export type PosItemSort = (typeof POS_ITEM_SORTS)[number];

export function isPosCategorySort(value: unknown): value is PosCategorySort {
  return POS_CATEGORY_SORTS.some((option) => option === value);
}

export function isPosItemSort(value: unknown): value is PosItemSort {
  return POS_ITEM_SORTS.some((option) => option === value);
}
