import { test, expect, type Page } from '@playwright/test';
import { E2E_PASSWORD, setLanguage } from './helpers/test-auth';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { readSetting, writeSetting } from './helpers/kitchen-fixture';

/**
 * FactorPOS KOT till layout (settings `kot_till_layout`, KOT edition): colour
 * name-only cards, no customer search, Dine in / Takeaway / Express tabs that stay
 * selected after a sale, and Express taking payment now even on a pay-later till.
 * Upstream specs run with the layout off (tests/e2e-server.cjs).
 */

async function login(page: Page): Promise<void> {
  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20_000 });
  await setLanguage(page, 'en');
}

test('KOT till layout: colour cards, Express pays now and stays selected', async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const layoutBefore = await readSetting(request, 'kot_till_layout');
  const billingBefore = await readSetting(request, 'billing_type');
  try {
    await writeSetting(request, 'kot_till_layout', 'on');
    // A pay-later till: only Express should take payment straight away.
    await writeSetting(request, 'billing_type', 'postpaid');
    await page.setViewportSize({ width: 1366, height: 768 });
    await login(page);
    await page.goto(`${BASE}/pos`);

    const tabs = page.getByTestId('pos-order-type-tabs');
    await expect(tabs).toHaveAttribute('data-kot-tabs', 'true');
    await expect(tabs.getByRole('button')).toHaveText([/Dine in/, /Takeaway/, /Express/]);
    await expect(page.getByPlaceholder(/Search by phone or name/)).toHaveCount(0);

    const coffee = page.getByTestId('pos-product-card').filter({ hasText: 'E2E Coffee' });
    await expect(coffee).toHaveAttribute('data-colour-card', 'true');
    await expect(coffee.locator('img')).toHaveCount(0);

    await page.getByTestId('pos-order-type-express').click();
    await expect(page.getByTestId('pos-order-type-express')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(page.getByTestId('pos-place-order-btn')).toHaveClass(/bg-red-600/);

    await coffee.click();
    await expect(page.getByTestId('cart-item')).toHaveCount(1);
    await page.getByTestId('pos-place-order-btn').click();

    const checkout = page.getByTestId('prepaid-checkout-modal');
    await expect(checkout).toBeVisible({ timeout: 10_000 });
    const paid = page.waitForResponse(
      (res) => res.request().method() === 'POST' && /\/api\/bills\/\d+\/payments$/.test(res.url()),
    );
    await checkout.getByTestId('prepaid-exact-cash-btn').click();
    expect((await paid).ok()).toBeTruthy();
    await expect(checkout).not.toBeVisible({ timeout: 10_000 });

    await expect(page.getByTestId('cart-item')).toHaveCount(0);
    await expect(page.getByTestId('pos-order-type-express')).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  } finally {
    await writeSetting(request, 'kot_till_layout', layoutBefore ?? 'off');
    await writeSetting(request, 'billing_type', billingBefore ?? 'prepaid');
  }
});
