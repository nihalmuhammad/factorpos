import { test, expect } from '@playwright/test';
import { E2E_BASE_URL as BASE } from './helpers/urls';
import { E2E_PASSWORD, setLanguage } from './helpers/test-auth';

/**
 * FactorPOS: on a delivery order, picking a customer fills the delivery address with
 * their saved address, and staff can still edit it. (A typed address is never
 * overwritten: tests/factorpos-customizations.test.ts.)
 */
test('Delivery: picking a customer fills their saved address', async ({ page }) => {
  const loginResponse = await page.request.post(`${BASE}/api/auth/login`, {
    data: { email: 'manager@flo.local', password: E2E_PASSWORD },
  });
  expect(loginResponse.ok()).toBeTruthy();
  const { access_token: token } = await loginResponse.json();
  const suffix = String(Date.now()).slice(-4);
  const name = `Saved Address ${suffix}`;
  const phone = `+66 82 556 ${suffix}`;
  const address = `Building ${suffix}, Prince Naif Rd`;
  const created = await page.request.post(`${BASE}/api/customers`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { name, phone, address },
  });
  expect(created.ok()).toBeTruthy();

  await page.goto(`${BASE}/auth/login`);
  await page.locator('#email').fill('manager@flo.local');
  await page.locator('#password').fill(E2E_PASSWORD);
  await page.locator('button[type="submit"]').click();
  await page.waitForURL('**/pos/**', { timeout: 20_000 });
  await setLanguage(page, 'en');
  await page.goto(`${BASE}/pos`);
  await expect(page.getByTestId('pos-product-grid')).toBeVisible({ timeout: 20_000 });

  await page
    .getByTestId('pos-order-type-tabs')
    .getByRole('button', { name: 'Delivery', exact: true })
    .click();
  const customerInput = page.getByTestId('pos-customer-search-input').first();
  await customerInput.fill(phone);
  await page.getByRole('button').filter({ hasText: name }).first().click();

  const summary = page.getByTestId('pos-order-details-summary');
  await expect(summary).toContainText(address);
  await summary.click();
  const addressInput = page.getByTestId('pos-delivery-address-input');
  await expect(addressInput).toHaveValue(address);

  // Staff can still edit it for this order.
  await addressInput.fill('Office today');
  await expect(addressInput).toHaveValue('Office today');
});
