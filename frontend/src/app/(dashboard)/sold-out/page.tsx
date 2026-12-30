'use client';

// FactorPOS: the whole menu with a switch for each dish and size. What is switched off stays
// on the POS in grey, until staff switch it on again.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import toast from 'react-hot-toast';
import { useTranslations } from 'use-intl';
import { Toggle } from '@/components/settings/Toggle';
import api from '@/lib/api';
import { DUNCH_BUILD } from '@/lib/product';
import { activeVariants } from '@/lib/product-variants';
import { withSoldOut } from '@/lib/sold-out';
import type { Category, Product } from '@/lib/types';

const isAnySoldOut = (product: Product) =>
  !!product.sold_out || activeVariants(product.variants).some((size) => size.sold_out);

export default function SoldOutPage() {
  const t = useTranslations('pos');
  const tCommon = useTranslations('common');
  const [products, setProducts] = useState<Product[] | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [search, setSearch] = useState('');
  const [onlySoldOut, setOnlySoldOut] = useState(false);

  /** What was read before a switch was tapped is old by the time it arrives. */
  const taps = useRef(0);

  const load = useCallback(async () => {
    const before = taps.current;
    try {
      const [cats, dishes] = await Promise.all([
        api.get('/categories?active=1'),
        api.get('/products?active=1'),
      ]);
      if (taps.current !== before) return;
      setCategories(cats.data.categories ?? []);
      setProducts(dishes.data.products ?? []);
    } catch {
      toast.error(t('menuLoadFailed'), { id: 'sold-out-load' });
    }
  }, [t]);
  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), 15_000); // another POS can change it too
    window.addEventListener('dunch-menu', load);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      window.removeEventListener('dunch-menu', load);
    };
  }, [load]);

  const change = async (product: Product, variantId: string | null, soldOut: boolean) => {
    taps.current += 1;
    setProducts((all) =>
      (all ?? []).map((each) =>
        each.id === product.id ? withSoldOut(each, variantId, soldOut) : each,
      ),
    );
    try {
      await api.post(`/products/${product.id}/sold-out`, { variantId, soldOut });
      taps.current += 1;
    } catch {
      toast.error(tCommon('saveFailed'));
      void load();
    }
  };

  const groups = useMemo(() => {
    const wanted = search.trim().toLowerCase();
    const shown = (products ?? []).filter(
      (product) =>
        product.name.toLowerCase().includes(wanted) && (!onlySoldOut || isAnySoldOut(product)),
    );
    const known = new Set(categories.map((category) => String(category.id)));
    return [
      ...categories.map((category) => ({
        id: String(category.id),
        name: category.name,
        dishes: shown.filter((product) => String(product.category_id) === String(category.id)),
      })),
      {
        id: '',
        name: '',
        dishes: shown.filter((product) => !known.has(String(product.category_id))),
      },
    ].filter((group) => group.dishes.length > 0);
  }, [products, categories, search, onlySoldOut]);

  if (!products) return null;
  const count = products.filter(isAnySoldOut).length;

  const row = (product: Product, variantId: string | null, name: string, soldOut: boolean) => (
    <div className="flex min-h-14 items-center gap-3 px-4">
      <span
        className={`min-w-0 flex-1 ${variantId ? 'ps-5 text-sm' : 'font-medium'} ${soldOut ? 'text-muted-foreground' : ''}`}
      >
        {name}
      </span>
      <span
        className={`text-sm ${soldOut ? 'font-medium text-destructive' : 'text-muted-foreground'}`}
      >
        {t(soldOut ? 'soldOut' : 'soldOutAvailable')}
      </span>
      <Toggle
        value={!soldOut}
        label={variantId ? `${product.name}, ${name}` : name}
        onChange={(available) => void change(product, variantId, !available)}
      />
    </div>
  );
  const filter = (label: string, chosen: boolean, onlyThese: boolean) => (
    <button
      type="button"
      aria-pressed={chosen}
      onClick={() => setOnlySoldOut(onlyThese)}
      className={`h-10 rounded-lg px-4 text-sm font-medium ${chosen ? 'bg-brand text-white' : 'border border-border bg-card hover:bg-muted'}`}
    >
      {label}
    </button>
  );

  return (
    <div className="mx-auto max-w-5xl space-y-5 p-2 md:p-4">
      <header>
        <h1 className="text-2xl font-bold">{t('soldOut')}</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('soldOutHint')} {DUNCH_BUILD && t('soldOutOnline')}
        </p>
      </header>
      <div className="flex flex-wrap gap-2">
        <label className="relative min-w-60 flex-1">
          <Search
            size={16}
            className="absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            type="search"
            aria-label={t('searchProducts')}
            placeholder={t('searchProducts')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="h-10 w-full rounded-lg border border-border bg-card pe-3 ps-9 text-sm outline-none focus:border-brand"
          />
        </label>
        {filter(t('allCategories'), !onlySoldOut, false)}
        {filter(`${t('soldOut')} (${count})`, onlySoldOut, true)}
      </div>
      {groups.map((group) => (
        <section key={group.id} className="space-y-2">
          {group.name && <h2 className="text-sm font-semibold">{group.name}</h2>}
          <div className="grid items-start gap-3 lg:grid-cols-2">
            {group.dishes.map((product) => (
              <div
                key={product.id}
                data-testid="sold-out-dish"
                className="divide-y divide-border rounded-xl border border-border bg-card"
              >
                {row(product, null, product.name, !!product.sold_out)}
                {activeVariants(product.variants).map((size) => (
                  <div key={size.id}>{row(product, size.id, size.name, !!size.sold_out)}</div>
                ))}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
