import { activeVariants } from './product-variants';
import type { Product } from './types';

/** FactorPOS: the dish as it looks after a switch, before the server has answered. */
export function withSoldOut(product: Product, variantId: string | null, soldOut: boolean): Product {
  const variants = product.variants?.map((size) =>
    variantId === null || size.id === variantId ? { ...size, sold_out: soldOut } : size,
  );
  const sizes = activeVariants(variants);
  return {
    ...product,
    variants,
    sold_out: sizes.length ? sizes.every((size) => size.sold_out) : soldOut,
  };
}
