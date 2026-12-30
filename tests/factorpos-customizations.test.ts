/**
 * FactorPOS customization guard.
 *
 * FactorPOS merges FloCafe updates from `upstream`. A merge must never undo a
 * FactorPOS customization silently, so each one is pinned here. If an
 * upstream merge breaks this test, resolve the merge in FactorPOS's favour, or
 * change the customization on purpose and update this test (and
 * docs/FACTORPOS_CUSTOMIZATIONS.md) in the same commit.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FACTORPOS_DEFAULTS } from '../shared/factorpos-defaults';
import {
  formatCurrencyForTenant,
  formatDateForTenant,
  formatNumberForTenant,
  getCountryByCode,
} from '../main/countries';

const root = path.resolve(__dirname, '..');
const read = (relativePath: string): string =>
  fs.readFileSync(path.join(root, relativePath), 'utf8');
const pkg = JSON.parse(read('package.json'));
const ARABIC_INDIC_DIGITS = /[٠-٩۰-۹]/;

/** UI languages offered in the language picker. FactorPOS doesn't widen this list (plan §5). */
const FACTORPOS_SELECTABLE_LANGUAGES = ['de', 'en', 'es', 'fa', 'fil', 'fr', 'pt', 'tr'];

test('product identity stays FactorPOS', () => {
  assert.equal(pkg.name, 'factorpos');
  assert.equal(
    pkg.build.appId,
    'com.factorpos.desktop',
    'unique app ID keeps FactorPOS apart from FloCafe installs',
  );
  assert.equal(pkg.build.productName, 'FactorPOS');
  assert.match(pkg.build.win.artifactName, /^factorpos-/);
  assert.match(pkg.build.mac.artifactName, /^factorpos-/);
  assert.equal(
    pkg.build.win.target.some((target: { target: string }) => target.target === 'nsis'),
    true,
    'Windows NSIS installer stays a build target',
  );

  const indexTs = read('main/index.ts');
  assert.match(indexTs, /app\.name = 'factorpos';/);
  assert.match(
    indexTs,
    /app\.setPath\('userData', path\.join\(os\.homedir\(\), '\.config', 'factorpos'\)\)/,
    'shop data stays in the factorpos data folder',
  );
  assert.match(indexTs, /label: branded\('About FactorPOS'\)/);

  assert.equal(
    findKey(read('frontend/src/lib/i18n/messages/en.json'), 'aboutFloCafe'),
    'About FactorPOS',
  );
  assert.match(
    read('main/services/google-drive.ts'),
    /DRIVE_BACKUP_FOLDER_NAME = 'FactorPOS Backups'/,
  );
  assert.match(
    read('frontend/src/lib/printer/branding.ts'),
    /RECEIPT_BRANDING = 'Powered by FactorPOS'/,
  );
  assert.match(
    read('main/printers/formatting-helpers.ts'),
    /RECEIPT_BRANDING = 'Powered by FactorPOS'/,
  );
});

test('what cashiers, owners and customers see says FactorPOS, not Flo', () => {
  const en = read('frontend/src/lib/i18n/messages/en.json');
  const ar = read('frontend/src/lib/i18n/messages/ar.json');
  assert.equal(findKey(en, 'appTitle'), 'FactorPOS');
  assert.equal(findKey(ar, 'brandName'), 'FactorPOS', 'Arabic sidebar fallback name');
  assert.equal(JSON.parse(en).print.test.title, 'FactorPOS Printer Test');
  assert.match(read('main/status-messages.ts'), /starting: \['Starting FactorPOS'/);
  assert.doesNotMatch(read('main/status-messages.ts'), /(?<![A-Za-z])Flo(?![A-Za-z])/);
  assert.doesNotMatch(
    read('main/print/print-labels.generated.ts'),
    /(?<![A-Za-z])Flo(?![A-Za-z])|FloCafe/,
  );
  assert.match(read('main/printers/document-menu.ts'), /Powered by FactorPOS/);
  assert.doesNotMatch(read('frontend/src/lib/printer/menu-web-print.ts'), /Powered by FloCafe/);
  assert.match(read('main/window-options.ts'), /title: branded\('FactorPOS'\),/);
  assert.match(
    read('main/index.ts'),
    /host: 'factorpos'/,
    'the till is factorpos.local on the LAN',
  );
  assert.match(read('main/services/google-drive.ts'), /_factorpos_backups/);
  assert.doesNotMatch(
    read('frontend/src/app/setup/page.tsx'),
    /flopos\.com\/(terms|privacy|disclaimer)/,
  );
  assert.doesNotMatch(read('frontend/src/lib/printer/ai-help.ts'), /flopos|FloCafe/);
  assert.match(read('main/downgrade-recovery.ts'), /nihalmuhammad\/factorpos\/releases/);
});

test('shop PCs update from FactorPOS releases only', () => {
  assert.deepEqual(
    {
      provider: pkg.build.publish.provider,
      owner: pkg.build.publish.owner,
      repo: pkg.build.publish.repo,
    },
    { provider: 'github', owner: 'nihalmuhammad', repo: 'factorpos' },
    'the updater feed must point at the FactorPOS repository, never FloCafe',
  );

  const release = read('.github/workflows/factorpos-release.yml');
  assert.match(release, /tags:\s*\n\s*- 'v\*'/, 'FactorPOS releases are cut from v* tags');
  assert.match(release, /--win nsis --x64 --publish never/);
  assert.match(release, /channel=beta; PRERELEASE=true|CHANNEL=beta; PRERELEASE=true/);

  const upstreamRelease = read('.github/workflows/release.yml');
  assert.doesNotMatch(
    upstreamRelease,
    /- 'v\*'|- "v\*"/,
    "upstream release.yml must not also fire on FactorPOS's v* tags",
  );

  assert.match(
    read('.github/workflows/factorpos-upstream-sync.yml'),
    /^on:\s*\n\s*workflow_dispatch:\s*$/m,
    'the FloCafe review workflow is kept and runs only on demand',
  );
  assert.match(
    read('.github/workflows/full-cross-platform-matrix.yml'),
    /^on:\s*\n\s*workflow_dispatch:\s*$/m,
    'the cross-platform matrix stays manual-only (Actions usage policy)',
  );
});

test('an update is never installed without a fresh database backup', () => {
  assert.match(read('main/updater-shutdown.ts'), /backupBeforeInstall\?: \(\) => Promise<void>;/);
  assert.match(read('main/updater-shutdown.ts'), /await backupBeforeInstall\(\);/);
  const indexTs = read('main/index.ts');
  const handler = indexTs.slice(
    indexTs.indexOf('restartAndInstallHandler: createRestartAndInstallHandler('),
  );
  assert.match(
    handler.slice(0, 900),
    /backupBeforeInstall: async \(\) => \{\s*const backup = await createBackup\(\);/,
    'restart-and-install wires the pre-install backup',
  );
});

test('Saudi defaults: English UI, SAR, Riyadh time, digits 0-9', () => {
  assert.deepEqual(
    { ...FACTORPOS_DEFAULTS },
    {
      country: 'SA',
      currency: 'SAR',
      timezone: 'Asia/Riyadh',
      language: 'en',
      numberDigits: 'latin',
    },
  );
  assert.match(
    read('main/routes/auth.ts'),
    /FACTORPOS_DEFAULTS/,
    'first-run setup API uses the FactorPOS defaults',
  );

  const sa = getCountryByCode('SA');
  assert.ok(sa);
  assert.equal(sa.currency, 'SAR');
  assert.equal(sa.timezone, 'Asia/Riyadh');
  assert.ok(sa.localeOptions?.digits?.includes('latin'), 'Saudi profile offers Western digits');

  const digits = { digits: FACTORPOS_DEFAULTS.numberDigits };
  const samples = [
    formatCurrencyForTenant(1234.5, 'SA', 'SAR', digits),
    formatNumberForTenant(9876543, 'SA', digits),
    formatDateForTenant(
      new Date('2026-11-09T12:34:00Z'),
      'SA',
      FACTORPOS_DEFAULTS.timezone,
      digits,
      {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      },
    ),
  ];
  for (const sample of samples) {
    assert.doesNotMatch(String(sample), ARABIC_INDIC_DIGITS, `"${sample}" must use digits 0-9`);
    assert.match(String(sample), /[0-9]/);
  }
});

test('language picker keeps the FactorPOS language list', () => {
  const source = read('frontend/src/lib/i18n/languages.ts');
  const selectable: string[] = [];
  const entry = /^ {2}['"]?([a-z-]+)['"]?: \{[\s\S]*?selectable: (true|false)/gm;
  for (let match = entry.exec(source); match; match = entry.exec(source)) {
    if (match[2] === 'true') selectable.push(match[1]);
  }
  assert.deepEqual(
    selectable.sort(),
    FACTORPOS_SELECTABLE_LANGUAGES,
    'new upstream languages may be added with selectable: false, but the picker list stays the same',
  );
});

test('compact receipt stays the FactorPOS order note', () => {
  const compact = read('main/printers/document-compact.ts');
  assert.match(compact, /ORDER NOTE/);
  assert.match(compact, /TOKEN #\$\{meta\.tokenNumber\}/, 'compact receipt prints the day token');
  assert.doesNotMatch(
    compact,
    /appendPoweredByFooter/,
    'compact order note carries no branding footer',
  );
  assert.match(read('shared/print/document.ts'), /readonly tokenNumber: number \| null;/);
});

test('bill formats follow the printer setting; only compact is the token ORDER NOTE', () => {
  const usePrinter = read('frontend/src/hooks/usePrinter.ts');
  assert.match(usePrinter, /compactLayout: rasterBillTemplate === 'compact'/);
  assert.doesNotMatch(usePrinter, /compactLayout: true/, 'browser bills are not forced compact');
  assert.match(
    read('frontend/src/lib/printer/web-print.ts'),
    /compactLayout && meta\?\.tokenNumber !== null/,
    'browser token line is compact-only',
  );
  assert.match(read('main/db.ts'), /'2026-11-24-bill-template-compact-default'/);
});

test('Saudi simplified tax invoice with the ZATCA QR is a core bill format', () => {
  assert.match(
    read('main/services/print-templates.ts'),
    /CORE_BILL_TEMPLATES = \['classic', 'compact', 'saudi'\]/,
  );
  assert.match(read('main/printers/thermal.ts'), /renderSaudiReceiptViaDocument/);
  assert.match(read('frontend/src/app/(dashboard)/settings/page.tsx'), /id: 'saudi'/);
  assert.match(read('frontend/src/hooks/usePrinter.ts'), /\/bills\/\$\{bill\.id\}\/zatca-qr/);
  assert.match(read('main/routes/bills.ts'), /'\/:id\/zatca-qr'/);
  // Until FactorPOS signs and reports invoices, the Saudi format is a marked preview.
  assert.match(read('shared/print/zatca-qr.ts'), /export const ZATCA_PREVIEW_ONLY = true;/);
});

test('ZATCA fiscal records stay wired into payments and refunds, off by default', () => {
  const bills = read('main/routes/bills.ts');
  assert.ok(
    (bills.match(/recordFiscalInvoiceIfPaid\(db, /g) ?? []).length >= 4,
    'every paid path records',
  );
  assert.match(read('main/services/refund.ts'), /recordRefundCreditNote\(db, req\.billId/);
  const db = read('main/db.ts');
  assert.match(db, /'2026-11-24-zatca-fiscal-records'/);
  assert.match(db, /VALUES \('zatca_environment', 'disabled', \?\)/);
  assert.match(db, /zatca_fiscal_documents_no_delete/);
  assert.match(db, /'2026-11-24-zatca-credentials'/);
  // Electron's BoringSSL has no secp256k1; signing must keep using @noble/curves.
  assert.match(read('main/services/zatca/signing.ts'), /from '@noble\/curves\/secp256k1'/);
  assert.equal(pkg.dependencies['@noble/curves'], '1.9.7');
});

test('pay-first checkout finishes before printing; failed prints keep a Reprint card', () => {
  const page = read('frontend/src/app/(dashboard)/pos/page.tsx');
  const prepaidStart = page.indexOf('const handlePrepaidCheckout = async (');
  const prepaid = page.slice(prepaidStart, page.indexOf('\n  };\n', prepaidStart));
  assert.ok(prepaidStart > 0, 'the pay-first handler exists');
  const background =
    /void \(async \(\) => \{\s*await printKotIfEnabled\(order, originContext\);[\s\S]*?\}\)\(\)/;
  assert.match(prepaid, background, 'the KOT and receipt print in a background task');
  // fastCheckout is on in both editions; the awaited branch only remains for a flag off.
  const kotBranch =
    /\} else \{\s*await printKotIfEnabled\(order, originContext\);[\s\S]*?await printBillForTenant\([^;]*;/;
  assert.match(prepaid, kotBranch, 'the awaited branch is kept for fastCheckout off');
  const outsideBackground = prepaid.replace(background, '').replace(kotBranch, '');
  assert.doesNotMatch(
    outsideBackground,
    /await printKotIfEnabled\(/,
    'the checkout does not wait for the KOT',
  );
  assert.doesNotMatch(outsideBackground, /await printBillForTenant\(/, 'nor for the receipt');
  assert.match(page, /const isPrintFailure = entry\.operation === 'printer\.print';/);
  assert.match(
    page,
    /!isPrintFailure &&\s*entry\.outcome === 'unknown'/,
    'a print failure is not a payment',
  );
  assert.match(page, /reprint: \(\) => printKotIfEnabled\(order, origin, true\)/);
  assert.match(page, /reprint: \(\) => printBillForTenant\(bill, true, undefined, origin\)/);
  assert.match(page, /data-testid="pos-support-error-reprint"/);
  assert.match(
    page,
    /closeWhenNothingToShow=\{fastCheckout\}\s*exactCashButton=\{kotTill\}\s*onClose=\{closePrepaidCheckoutModal\}/,
  );
  assert.match(page, /if \(fastCheckout\) \{/, 'background printing follows fastCheckout');
  assert.match(
    page,
    /onPrintBill=\{handleModalPrintBill\}\s*closeWhenNothingToShow=\{fastCheckout\}/,
    'the table payment screen also closes when it has nothing to show',
  );
  assert.match(
    read('frontend/src/components/pos/PaymentModal.tsx'),
    /if \(closeWhenNothingToShow && settledChange <= 0 && earned <= 0 && !cartCustomer\?\.phone\) \{\s*onPaid\(\);/,
  );
});

test('dine-in: the till never pre-picks a table; Place Order asks for one', () => {
  const page = read('frontend/src/app/(dashboard)/pos/page.tsx');
  assert.doesNotMatch(
    page,
    /tbl\.status === 'available' && !heldOrders\.hasHeldOrder\(tbl\.id\)/,
    'no next-free-table pre-pick (FloCafe 3.13.13)',
  );
  assert.match(page, /if \(staleSelection\) cart\.setTableId\(null\);/);
  assert.match(
    page,
    /cart\.orderType === 'dine_in' &&\s*tablesRequired &&\s*!cart\.tableId\s*\) \{\s*setShowTablePicker\(true\);/,
    'Place Order opens the table picker while no table is chosen',
  );
});

test('the table picker fits a 21-table shop on one screen (up to 6 per row)', () => {
  const picker = read('frontend/src/components/pos/TablePickerModal.tsx');
  assert.match(picker, /grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6/);
  assert.match(picker, /lg:max-w-5xl/);
  assert.match(picker, /numeric: true/, 'tables sort T1, T2 … T10, not T1, T10, T2');
});

test('KOT till layout is the KOT edition only', () => {
  const { editionFeatures } = require('../shared/edition');
  assert.equal(editionFeatures('kot').kotTill, true);
  assert.equal(editionFeatures('zatca').kotTill, false);
});

test('best sellers: most sold in 30 days first, ties keep the saved order', () => {
  const { sortProducts } = require('../frontend/src/lib/pos-sort');
  const products = [
    { id: 'a', name: 'A' },
    { id: 'b', name: 'B' },
    { id: 'c', name: 'C' },
  ];
  const ids = (list: { id: string }[]) => list.map((p) => p.id).join('');
  assert.equal(ids(sortProducts(products, 'best_sellers', { c: 9, b: 2 })), 'cba');
  assert.equal(ids(sortProducts(products, 'best_sellers', { b: 1, c: 1 })), 'bca');
  assert.equal(ids(sortProducts(products, 'best_sellers', null)), 'abc', 'no data: saved order');
  const { readPosSortSettings } = require('../main/lib/pos-sort');
  assert.equal(
    readPosSortSettings({ pos_item_sort: 'name' }, true).item_sort,
    'best_sellers',
    'KOT till: always most sold first',
  );
  assert.equal(readPosSortSettings({ pos_item_sort: 'name' }).item_sort, 'name');
  assert.equal(readPosSortSettings({ pos_item_sort: 'best_sellers' }).item_sort, 'saved');
  const { isPosItemSortChoice } = require('../shared/pos-sort');
  assert.equal(isPosItemSortChoice('best_sellers'), false, 'not offered in Settings');
  assert.match(
    read('main/server-app.ts'),
    /readPosSortSettings\(\s*settings,\s*kotTillLayoutOn\(currentEdition\(\), settings\[KOT_TILL_LAYOUT_SETTING\]\),?\s*\)/,
    'the waiter app follows the same rule',
  );
  assert.match(read('main/server-app.ts'), /app\.get\('\/api\/products\/sales-rank'/);
  assert.match(read('frontend/src/app/server-standalone/page.tsx'), /salesRank=\{salesRank\}/);
  const products_route = read('main/routes/products.ts');
  assert.match(products_route, /router\.get\('\/sales-rank'/);
  assert.match(
    read('frontend/src/app/(dashboard)/settings/page.tsx'),
    /POS_ITEM_SORT_CHOICES\.map/,
  );
  assert.ok(
    products_route.indexOf("router.get('/sales-rank'") <
      products_route.indexOf("router.get('/:id'"),
    'the sales-rank route is matched before /:id',
  );
  assert.match(
    read('main/routes/settings.ts'),
    /readPosSortSettings\(\s*settings,\s*kotTillLayoutOn\(currentEdition\(\), settings\[KOT_TILL_LAYOUT_SETTING\]\),?\s*\)/,
  );
  const { kotTillLayoutOn } = require('../shared/edition');
  assert.equal(kotTillLayoutOn('kot', undefined), true, 'on by default on a KOT till');
  assert.equal(kotTillLayoutOn('kot', 'off'), false, 'the owner can turn it off');
  assert.equal(kotTillLayoutOn('zatca', 'on'), false, 'never on a ZATCA till');
});

test('KOT till: order type stays after a sale; Express is takeaway paid now', () => {
  const { useCartStore } = require('../frontend/src/store/cart');
  const cart = useCartStore.getState();
  cart.setKeepOrderType(true);
  cart.setExpress(true);
  assert.equal(useCartStore.getState().orderType, 'takeaway', 'Express is a takeaway sale');
  useCartStore.getState().clearCart();
  assert.equal(useCartStore.getState().express, true, 'Express stays selected');
  useCartStore.getState().setOrderType('dine_in');
  assert.equal(useCartStore.getState().express, false, 'another tab leaves Express');
  useCartStore.getState().setKeepOrderType(false);
  useCartStore.getState().setOrderType('takeaway');
  useCartStore.getState().clearCart();
  assert.equal(useCartStore.getState().orderType, 'dine_in', 'other tills reset to dine in');
  const page = read('frontend/src/app/(dashboard)/pos/page.tsx');
  assert.match(
    page,
    /const shouldTakePaymentNow = billingIsPrepaid \|\| \(kotTill && cart\.express\);/,
  );
  assert.match(page, /setKeepOrderType\(kotTill\)/);
  assert.match(page, /showCustomerSearch=\{!kotTill\}/);
  assert.match(page, /colourCards=\{kotTill\}/);
  assert.match(page, /exactCashButton=\{kotTill\}/);
  assert.match(
    page,
    /const effectiveItemSort = kotTill \? 'best_sellers' : itemSort;/,
    'the KOT menu opens most sold first without waiting for the sort setting',
  );
  assert.match(read('frontend/src/hooks/useSalesRank.ts'), /SALES_RANK_STORAGE_KEY/);
  assert.match(
    read('frontend/src/components/pos/CartPanel.tsx'),
    /typeWholeQuantity=\{kotTill\}/,
    'KOT till: whole quantities can be typed (15 chapati)',
  );
  const tabs = read('frontend/src/components/pos/KotOrderTypeTabs.tsx');
  assert.match(
    tabs,
    /\['dine_in', 'takeaway', 'express'\]/,
    'no Delivery or Online on the KOT till',
  );
  assert.match(tabs, /express: \{\s*selected: 'bg-red-600/, 'Express is red');
  assert.match(
    read('frontend/src/components/pos/ProductGrid.tsx'),
    /nameToCardColor\(product\.name\)/,
  );
  assert.match(
    read('frontend/src/components/pos/PrepaidCheckoutModal.tsx'),
    /const rows: Payment\[\] = \[\{ method: 'cash', amount: exact \}\];/,
  );
});

test('the Windows print helper is built ahead of the first KOT', async () => {
  const { warmUpWindowsPrintHelper } = require('../main/printers/windows-raw-print-helper');
  assert.equal(await warmUpWindowsPrintHelper({ platform: 'darwin' }), 'skipped');
  assert.equal(await warmUpWindowsPrintHelper({ platform: 'win32', exists: () => true }), 'cached');
  let env: Record<string, string | undefined> = {};
  const saved = await warmUpWindowsPrintHelper({
    platform: 'win32',
    exists: () => false,
    run: async (_args: string[], runEnv: Record<string, string | undefined>) => {
      env = runEnv;
      return 'FLO_WARMUP=saved\n';
    },
  });
  assert.equal(saved, 'saved');
  assert.match(String(env.FLO_HELPER_DLL), /factorpos-raw-printer-[0-9a-f]{16}\.dll$/);
  assert.equal(
    await warmUpWindowsPrintHelper({
      platform: 'win32',
      exists: () => false,
      run: async () => {
        throw new Error('powershell missing');
      },
    }),
    'failed',
  );
  const { WINSPOOL_HELPER_WARMUP_SCRIPT } = require('../main/printers/windows-raw-print-helper');
  assert.doesNotMatch(
    WINSPOOL_HELPER_WARMUP_SCRIPT,
    /\[FloRawPrinter\]::SendRaw/,
    'warm-up never prints',
  );
  assert.match(
    read('main/index.ts'),
    /\n      setTimeout\(\(\) => void warmUpWindowsPrintHelper\(\), 5_000\)/,
    'warm-up runs on both editions',
  );
});

test('FactorPOS never contacts FloCafe cloud or telemetry inside the app', () => {
  const { floCloudDisabled, assertFloCloudAllowed } = require('../main/services/flo-cloud');
  assert.equal(floCloudDisabled({ type: 'browser' }), true, 'the app main process is cut off');
  assert.equal(floCloudDisabled({}), false, 'test runs (plain Node or Electron as Node) are not');
  assert.doesNotThrow(() => assertFloCloudAllowed('Cloud sync'), 'tests run outside Electron');
  const cloud = read('main/services/cloud-sync.ts');
  assert.match(
    cloud,
    /assertFloCloudAllowed\('Cloud sync'\);\s*assertOnlineAllowed\('Cloud sync'\);/,
  );
  assert.match(cloud, /private connectRelay\(\) \{\s*if \(floCloudDisabled\(\)\) return;/);
  const telemetry = read('main/services/telemetry.ts');
  assert.match(
    telemetry,
    /if \(floCloudDisabled\(\) \|\| matrixOffline\(\) \|\| !isTelemetryEnabled\(\)\) return false;/,
  );
  assert.match(
    telemetry,
    /if \(\s*floCloudDisabled\(\) \|\|\s*matrixOffline\(\) \|\|\s*telemetryStopping/,
  );
  assert.doesNotMatch(
    read('.github/workflows/factorpos-release.yml'),
    /POSTHOG/,
    'release builds ship no PostHog token, so PostHog sends nothing',
  );
  assert.doesNotMatch(
    read('main/services/google-drive.ts'),
    /flo-cloud|flopos\.com/,
    'Drive is separate',
  );
});

test('per-printer text only turns image printing off', () => {
  const {
    resolvePrinterProfile,
    capabilitiesForPrinter,
    withTextOnly,
    printerTextOnly,
  } = require('../main/printers/profiles');
  const profile = resolvePrinterProfile({ profile_id: 'generic-escpos-80' });
  const base = capabilitiesForPrinter(profile, '80mm');
  assert.equal(base.raster.enabled, true, 'the generic 80mm profile prints Arabic as images');
  assert.equal(withTextOnly(base, true).raster.enabled, false);
  assert.equal(withTextOnly(base, false), base);
  assert.equal(printerTextOnly({ text_only: 1 }), true);
  assert.equal(printerTextOnly({ text_only: 0 }), false);
  assert.equal(printerTextOnly(null), false);
  assert.match(read('main/db.ts'), /id: '2026-12-03-printer-text-only'/);
  assert.match(read('main/printers/thermal.ts'), /printerTextOnly\(printer\),\s*\),/);
});

test('per-printer Print QR as image is stored per printer and shown in the ZATCA edition only', () => {
  assert.match(read('main/db.ts'), /id: '2026-12-07-printer-qr-image'/);
  assert.match(read('main/printers/thermal.ts'), /printerQrImage\(printer\),\s*\);/);
  const routes = read('main/routes/printers.ts');
  assert.match(routes, /qr_image must be a boolean/);
  assert.match(routes, /qr_image: qrImage,/);
  assert.equal((routes.match(/UPDATE printers SET qr_image = \? WHERE id = \?/g) || []).length, 2);
  const tab = read('frontend/src/components/settings/PrintersSettingsTab.tsx');
  assert.match(tab, /\{editionZatca && \(\s*<label[\s\S]*?data-testid="printer-qr-image"/);
  assert.match(tab, /\.\.\.\(editionZatca \? \{ qr_image: printerForm\.qr_image \} : \{\}\)/);
});

test('Create Backup says why it was refused instead of a bare "Backup failed"', () => {
  const page = read('frontend/src/app/(dashboard)/settings/page.tsx');
  assert.match(page, /status === 429\) return tAuth\('recoverRateLimited'\)/);
  assert.match(page, /serverError === 'Invalid Master PIN'\)\s*return tAuth\('recoverWrongPin'\)/);
  assert.match(page, /status === 409\) return t\('masterPinRequiredForBackup'\)/);
  assert.match(page, /return \{ success: false, error: backupFailureMessage\(error\) \};/);
  assert.match(page, /toast\.error\(backupFailureMessage\(error\)\);/);
  assert.doesNotMatch(
    page,
    /catch \{\s*return \{ success: false, error: t\('backupFailedGeneric'\) \};/,
  );
});

test('Drive backups use a FactorPOS folder and the release build gets the Drive client', () => {
  const drive = read('main/services/google-drive.ts');
  assert.match(drive, /`\$\{sanitized\}_factorpos_backups` : 'factorpos_backups'/);
  // Renaming the visible folder must not change the hidden marker existing folders carry.
  assert.match(drive, /flo_destination_kind: 'flocafe',/);
  const release = read('.github/workflows/factorpos-release.yml');
  assert.match(release, /GOOGLE_DRIVE_CLIENT_ID: \$\{\{ secrets\.GOOGLE_DRIVE_CLIENT_ID \}\}/);
  assert.match(
    release,
    /GOOGLE_DRIVE_CLIENT_SECRET: \$\{\{ secrets\.GOOGLE_DRIVE_CLIENT_SECRET \}\}/,
  );
  assert.match(read('scripts/copy-runtime-assets.cjs'), /google-drive-client\.json/);
});

test('Windows prints reuse the compiled print helper', () => {
  const helper = read('main/printers/windows-raw-print-helper.ts');
  assert.match(helper, /\[System\.Reflection\.Assembly\]::LoadFrom\(\$dll\)/);
  assert.match(
    helper,
    /Add-Type -TypeDefinition \$helperSource/,
    'the in-memory compile stays as fallback',
  );
  assert.match(
    read('main/printers/thermal.ts'),
    /editionFeatures\(currentEdition\(\)\)\.fastCheckout\s*\? \{ FLO_HELPER_DLL: windowsPrintHelperDllPath\(\) \}/,
  );
  assert.ok(
    helper.indexOf('Get-CimInstance -ClassName Win32_Printer') >
      helper.indexOf('} catch {\n  $failure'),
    'the printer lookups run only after a failed print',
  );
});

test('ZATCA onboarding stays mounted; going live is confirmed, one way, with its own chain', () => {
  assert.match(read('main/routes/index.ts'), /app\.use\('\/api\/zatca', zatcaRoutes\)/);
  const routes = read('main/routes/zatca.ts');
  assert.match(routes, /zatca_live_confirm_required/, 'going live needs an explicit confirmation');
  assert.match(routes, /zatca_live_cannot_go_back/, 'a live till never returns to simulation');
  assert.match(routes, /FATOORA_BASE_URL\.production/, 'production onboarding uses the core API');
  const fiscal = read('main/services/zatca-fiscal.ts');
  assert.match(
    fiscal,
    /WHERE environment = \? ORDER BY counter DESC LIMIT 1/,
    'PIH per environment',
  );
  assert.match(
    fiscal,
    /zatca_original_invoice_other_environment/,
    'no live credit note for a simulation sale',
  );
  assert.match(read('main/db.ts'), /'2026-11-24-zatca-onboarding'/);
  assert.match(read('main/db.ts'), /'2026-12-02-zatca-chain-per-environment'/);
  assert.match(
    read('main/services/zatca/credentials.ts'),
    /environment === 'simulation' && process\.env\.FACTORPOS_ZATCA_PLAIN_TEST_KEYS === '1'/,
  );
  assert.match(
    read('frontend/src/app/(dashboard)/settings/page.tsx'),
    /<ZatcaSettingsCard /,
    'the ZATCA card is on the Tax tab',
  );
});

test('ZATCA reporting: queued with every signed document, worker runs with the app', () => {
  const fiscal = read('main/services/zatca-fiscal.ts');
  assert.ok(
    (fiscal.match(/enqueueReport\(db, id, createdAt\);/g) ?? []).length >= 2,
    'invoices and credit notes are queued',
  );
  const index = read('main/index.ts');
  assert.match(index, /zatcaReporting\.start\(\);/, 'worker starts with the app');
  assert.match(index, /run: \(\) => zatcaReporting\.stop\(\)/, 'worker stops on shutdown');
  assert.match(read('frontend/src/components/layout/Sidebar.tsx'), /href: '\/zatca'/);
  assert.match(
    read('frontend/src/components/layout/AuthGuard.tsx'),
    /\['\/zatca', 'reports\.view'\]/,
  );
  assert.match(read('frontend/src/app/(dashboard)/layout.tsx'), /<ZatcaReportingAlert \/>/);
});

test('editions: KOT by default; the ZATCA installer has its own identity and feed', () => {
  assert.equal(pkg.factorposEdition, 'kot', 'the default build is the KOT edition');
  const zatca = require('../scripts/editions/electron-builder-zatca.cjs');
  assert.equal(zatca.extraMetadata.factorposEdition, 'zatca');
  assert.notEqual(zatca.appId, pkg.build.appId, 'own app ID: own install and data folder');
  assert.equal(zatca.productName, 'FactorPOS ZATCA');
  assert.equal(zatca.publish.provider, 'generic');
  assert.match(zatca.publish.url, /\/releases\/download\/zatca-updates$/, 'own update feed');
  assert.match(zatca.win.artifactName, /^factorpos-zatca-/);
  assert.equal(pkg.build.publish.provider, 'github', 'KOT keeps the versioned GitHub feed');
  for (const file of [
    'frontend/src/app/(dashboard)/dashboard/page.tsx',
    'frontend/src/components/orders/OrderCard.tsx',
    'frontend/src/components/orders/OrdersMasterList.tsx',
    'frontend/src/components/orders/OrderDetailPanel.tsx',
  ]) {
    assert.match(read(file), /showsOrderToken && order\.token_number != null/, file);
  }
  const guard = read('frontend/src/components/layout/AuthGuard.tsx');
  assert.match(guard, /!editionAllowsPath\(currentTenant, pathname\)/, 'KOT cannot open /zatca');
  assert.match(guard, /editionAllowsPath\(tenant, path\)/, 'KOT never lands on /zatca');
  const workflow = read('.github/workflows/factorpos-release.yml');
  assert.match(workflow, /edition: zatca/, 'the release builds the ZATCA installer');
  assert.match(workflow, /gh release upload zatca-updates/, 'and refreshes its feed');
  // Submit Ticket secrets are stamped in the per-edition build job, so both installers get them.
  const buildJob = workflow.slice(
    workflow.indexOf('  build-windows:'),
    workflow.indexOf('  publish:'),
  );
  assert.match(buildJob, /edition: zatca/, 'the per-edition build job builds ZATCA');
  assert.match(
    buildJob,
    /name: Compile backend[\s\S]*?FACTORPOS_SUPPORT_TICKET_URL: \$\{\{ secrets\.FACTORPOS_SUPPORT_TICKET_URL \}\}/,
    'both editions stamp the Submit Ticket endpoint',
  );
  assert.ok(
    require('../scripts/editions/electron-builder-zatca.cjs').files.includes('dist/**/*'),
    'the ZATCA installer ships the stamped build identity',
  );
});

test('editions: Dunch POS shares no identity or update feed with the FactorPOS tills', () => {
  const zatca = require('../scripts/editions/electron-builder-zatca.cjs');
  const dunch = require('../scripts/editions/electron-builder-dunch.cjs');
  assert.equal(dunch.extraMetadata.factorposEdition, 'dunch');
  assert.equal(dunch.productName, 'Dunch POS');
  assert.equal(dunch.extraMetadata.name, 'dunch-pos', 'own update download folder');
  assert.equal(dunch.extraMetadata.productName, 'Dunch POS', 'own data folder');
  assert.equal(new Set([pkg.build.appId, zatca.appId, dunch.appId]).size, 3, 'three app IDs');
  assert.equal(dunch.publish.provider, 'generic');
  assert.match(dunch.publish.url, /\/releases\/download\/dunch-pos-updates$/, 'own update feed');
  assert.match(dunch.win.artifactName, /^dunch-pos-/);
  assert.equal(pkg.build.appId, 'com.factorpos.desktop', 'the KOT build is untouched');
});

test('release: installers build alongside the tests and publish waits for both', () => {
  const yaml = require('js-yaml') as { load: (text: string) => any };
  const text = read('.github/workflows/factorpos-release.yml');
  const { jobs, permissions } = yaml.load(text);

  assert.deepEqual(permissions, { contents: 'read' }, 'read-only by default');
  for (const [id, job] of Object.entries<any>(jobs)) {
    const expected =
      id === 'publish'
        ? { contents: 'write' }
        : id === 'ci-evidence'
          ? { actions: 'read', contents: 'read' }
          : undefined;
    assert.deepEqual(job.permissions, expected, `${id} permissions`);
  }
  for (const [, ref] of text.matchAll(/uses: (\S+)/g)) {
    assert.match(ref, /@[0-9a-f]{40}$/, `${ref} must be pinned to a commit SHA`);
  }

  assert.equal(jobs['build-windows'].needs, 'metadata', 'builds do not wait for the tests');
  assert.deepEqual(jobs.publish.needs, ['metadata', 'test-gate', 'build-windows']);
  for (const need of ['metadata', 'test-gate', 'build-windows']) {
    assert.match(jobs.publish.if, new RegExp(`needs\\.${need}\\.result == 'success'`));
  }

  const runs = (job: any) => job.steps.map((step: any) => step.run || '').join('\n');
  assert.match(runs(jobs.checks), /npm run lint/, 'lint always runs');
  assert.match(runs(jobs.checks), /npm run build:frontend\n\s*npm run build/, 'build always runs');
  assert.match(runs(jobs.checks), /npm run pretest/, "npm test's pretest always runs");
  assert.match(runs(jobs['ci-evidence']), /scripts\/factorpos-release\/ci-evidence\.cjs/);
  assert.equal(jobs['test-shards'].if, "needs.ci-evidence.outputs.covered != 'true'");
  assert.match(runs(jobs['test-shards']), /SHARD_TOTAL=4 SHARD_INDEX=\$\{\{ matrix\.shard \}\}/);
  assert.equal(jobs['test-shards'].strategy.matrix.include.length, 4);
  assert.deepEqual(jobs['test-gate'].needs, ['metadata', 'checks', 'ci-evidence', 'test-shards']);
  assert.equal(jobs['test-gate'].if, '${{ !cancelled() }}');

  // The CI lookup recognises ci.yml's shard jobs; keep the two in step.
  const ci = yaml.load(read('.github/workflows/ci.yml')).jobs['linux-tests'];
  const { evaluateShardJobs } = require('../scripts/factorpos-release/ci-evidence.cjs');
  const ciShards = ci.strategy.matrix.include.map((entry: any) => ({
    name: ci.name.replace('${{ matrix.shard_number }}', String(entry.shard_number)),
    status: 'completed',
    conclusion: 'success',
  }));
  assert.equal(ciShards.length, 4, 'ci.yml and the release fallback both use 4 shards');
  assert.equal(evaluateShardJobs(ciShards).ok, true, "the lookup reads ci.yml's job names");

  // Only the channel's update file goes to the ZATCA feed (not builder-debug.yml).
  assert.match(text, /gh release upload zatca-updates "release-zatca\/\$CHANNEL\.yml"/);
  assert.doesNotMatch(text, /release-zatca\/\*\.yml/);
});

test('release: CI on main stands in for the core suite only when it really passed', () => {
  const { evaluateRun, combineVerdicts } = require('../scripts/factorpos-release/ci-evidence.cjs');
  const sha = 'a'.repeat(40);
  const run = {
    id: 1,
    html_url: 'https://example.test/run/1',
    head_sha: sha,
    event: 'push',
    head_branch: 'main',
    status: 'completed',
    conclusion: 'success',
  };
  const shard = (n: number, conclusion = 'success') => ({
    name: `Core Test Suite (Shard ${n}/4)`,
    status: 'completed',
    conclusion,
  });
  const allShards = [1, 2, 3, 4].map((n) => shard(n));

  assert.equal(evaluateRun(run, allShards, sha).state, 'pass');
  assert.equal(evaluateRun({ ...run, status: 'in_progress' }, [], sha).state, 'pending');
  assert.equal(evaluateRun({ ...run, conclusion: 'failure' }, allShards, sha).state, 'fail');
  assert.equal(evaluateRun({ ...run, conclusion: 'cancelled' }, allShards, sha).state, 'fail');
  assert.equal(evaluateRun(run, allShards, 'b'.repeat(40)).state, 'fail', 'other commit');
  assert.equal(evaluateRun({ ...run, head_branch: 'feat/x' }, allShards, sha).state, 'fail');
  assert.equal(evaluateRun({ ...run, event: 'pull_request' }, allShards, sha).state, 'fail');
  // Path filtering can skip the shards and still leave the run green.
  assert.equal(
    evaluateRun(
      run,
      [1, 2, 3, 4].map((n) => shard(n, 'skipped')),
      sha,
    ).state,
    'fail',
  );
  assert.equal(evaluateRun(run, allShards.slice(0, 3), sha).state, 'fail', 'missing shard');
  assert.equal(evaluateRun(run, [...allShards, shard(4)], sha).state, 'fail', 'duplicate shard');
  assert.equal(evaluateRun(run, [], sha).state, 'fail', 'no shards at all');

  const pass = { state: 'pass', reason: '' };
  const pending = { state: 'pending', reason: '' };
  const fail = { state: 'fail', reason: '' };
  assert.equal(combineVerdicts([fail, pass]).state, 'pass', 'a later successful re-run counts');
  assert.equal(combineVerdicts([fail, pending]).state, 'pending', 'wait for a run still going');
  assert.equal(combineVerdicts([fail]).state, 'fail');
  assert.equal(combineVerdicts([]).state, 'none');
});

test('orders carry the day token and setup preselects Saudi Arabia', () => {
  const orders = read('main/routes/orders.ts');
  assert.match(
    orders,
    /const tokenNumber = generateTokenNumber\(\);/,
    'order creation assigns the day token',
  );
  assert.match(
    orders,
    /INSERT INTO orders \(order_number, token_number,/,
    'the token is stored with the order',
  );
  assert.match(
    read('main/routes/cash-closures.ts'),
    /resetTokenNumber\(businessDate\);/,
    'day close resets tokens',
  );
  const setup = read('frontend/src/app/setup/page.tsx');
  assert.match(
    setup,
    /useState<string>\(FACTORPOS_DEFAULTS\.country\)/,
    'setup preselects the FactorPOS country',
  );
  assert.match(
    setup,
    /useState<string>\(FACTORPOS_DEFAULTS\.timezone\)/,
    'setup preselects the FactorPOS timezone',
  );
  assert.doesNotMatch(
    read('frontend/src/lib/operation-failure.ts'),
    /'FloCafe /,
    'support ticket subjects say FactorPOS',
  );
});

test('setup lists the selected country first', () => {
  const { selectedCountryFirst } = require('../frontend/src/lib/factorpos-setup');
  const { COUNTRIES } = require('../main/countries');
  const pinned = [...COUNTRIES].sort((a: { code: string }, b: { code: string }) =>
    a.code === 'IN' ? -1 : b.code === 'IN' ? 1 : 0,
  );
  assert.equal(pinned[0].code, 'IN', 'fixture: FloCafe pins India first');
  const listed = selectedCountryFirst(pinned, FACTORPOS_DEFAULTS.country);
  assert.equal(listed[0].code, 'SA', 'the preselected Saudi Arabia is the first row, tick in view');
  assert.equal(listed.length, pinned.length, 'no country is dropped');
  assert.equal(
    selectedCountryFirst(pinned, '').length,
    pinned.length,
    'no selection leaves the list alone',
  );
  assert.match(
    read('frontend/src/app/setup/page.tsx'),
    /selectedCountryFirst\(/,
    'the setup screen uses the selected-country-first order',
  );
});

test('FactorPOS regression suites stay in npm test', () => {
  const testChain: string = pkg.scripts.test;
  for (const script of [
    'test:factorpos-customizations',
    'test:printer',
    'test:raster',
    'test:shutdown-lifecycle',
    'test:factorpos-migrations',
    'test:factorpos-saudi-invoice',
    'test:factorpos-editions',
    'test:factorpos-zatca-fiscal-records',
    'test:factorpos-zatca-engine',
    'test:factorpos-zatca-onboarding',
    'test:factorpos-zatca-reporting',
    'test:monthly-vat-export',
    'test:cash-closures',
    'test:country-localization',
    'test:currency',
    'test:issue-390-locale-preference-invariants',
    'test:first-run',
  ]) {
    assert.ok(
      testChain.includes(`npm run ${script} `) || testChain.endsWith(`npm run ${script}`),
      `${script} is part of npm test`,
    );
  }
});

/** Finds a string value for a key anywhere in a JSON document. */
function findKey(json: string, key: string): unknown {
  const search = (node: unknown): unknown => {
    if (!node || typeof node !== 'object') return undefined;
    for (const [name, value] of Object.entries(node)) {
      if (name === key) return value;
      const nested = search(value);
      if (nested !== undefined) return nested;
    }
    return undefined;
  };
  return search(JSON.parse(json));
}

test('delivery: picking a customer fills their saved address, never over a typed one', () => {
  const { useCartStore, withSavedAddress } = require('../frontend/src/store/cart');
  const saved = {
    id: 'c1',
    name: 'Ahmed',
    phone: '055',
    address: 'Saved street 1',
  };
  const cart = () => useCartStore.getState();
  cart().setKeepOrderType(false);
  cart().clearCart();

  cart().setOrderType('delivery');
  cart().setCustomer(saved);
  assert.equal(cart().deliveryAddress, 'Saved street 1', 'empty box takes the saved address');

  cart().setDeliveryAddress('Office today');
  cart().setCustomer({ ...saved, address: 'Another saved' });
  assert.equal(cart().deliveryAddress, 'Office today', 'a typed address is kept');

  cart().clearCart();
  cart().setCustomer(saved);
  assert.equal(cart().deliveryAddress, '', 'dine-in carries no address');
  cart().setOrderType('delivery');
  assert.equal(cart().deliveryAddress, 'Saved street 1', 'switching to Delivery fills it too');
  cart().clearCart();

  assert.equal(withSavedAddress('', { address: '  ' }), '', 'a blank saved address is ignored');
  assert.equal(withSavedAddress('', null), '');
  assert.equal(withSavedAddress('typed', { address: 'saved' }), 'typed');
  assert.match(
    read('main/routes/orders.ts'),
    /rememberFirstDeliveryAddress\(db, orderCustomerId, deliveryAddress\)/,
    'the first typed delivery address is saved on the customer',
  );
});

test('Auto-print delivery slip is a per-till setting, off by default', () => {
  assert.match(read('frontend/src/store/pos-settings.ts'), /autoPrintDeliverySlip: false,/);
  assert.match(
    read('frontend/src/components/settings/PrintersSettingsTab.tsx'),
    /markHydrationTouched\('autoPrintDeliverySlip'\)/,
  );
  assert.match(
    read('frontend/src/app/(dashboard)/settings/page.tsx'),
    /posSettings\.setAutoPrintDeliverySlip\(formSnapshot\.autoPrintDeliverySlip\)/,
  );
  const page = read('frontend/src/app/(dashboard)/pos/page.tsx');
  assert.match(page, /if \(!autoPrintDeliverySlip \|\| order\.type !== 'delivery'\) return;/);
  assert.equal(
    (page.match(/await printDeliverySlipIfEnabled\(order, originContext\);/g) || []).length,
    2,
    'pay-first tills print it after the bill (background and waited prints)',
  );
  assert.match(
    page,
    /await printKotIfEnabled\(orderForKot, originContext\);\s*if \(!isSessionCurrent\(\)\) return;\s*await printDeliverySlipIfEnabled\(orderForKot, originContext\);/,
    'pay-later tills print it when the order is placed',
  );
});

test('Delivery panel finds the customer by phone and offers the saved address', () => {
  const drawer = read('frontend/src/components/pos/OrderDetailsDrawer.tsx');
  assert.match(
    drawer,
    /data-testid="pos-delivery-customer">[\s\S]*?<CustomerSearch \/>/,
    'the Delivery panel has the same phone/name customer search as the POS top bar',
  );
  assert.match(
    drawer,
    /savedAddress && savedAddress !== cart\.deliveryAddress\.trim\(\)[\s\S]*?onClick=\{\(\) => cart\.setDeliveryAddress\(savedAddress\)\}/,
    'a typed address is kept; the saved one is a one-tap choice',
  );
});

test('Dunch POS has its own look and leaves the shop editions alone', () => {
  const pkg = require('../package.json');
  const zatca = require('../scripts/editions/electron-builder-zatca.cjs');
  const dunch = require('../scripts/editions/electron-builder-dunch.cjs');
  const { checkFrontendEdition } = require('../scripts/editions/check-frontend-edition.cjs');

  assert.equal(dunch.win.icon, 'dunch/branding/assets/icon.ico');
  assert.equal(pkg.build.win.icon, 'assets/icon.ico', 'shop tills keep the FactorPOS icon');
  assert.equal(zatca.win.icon, 'assets/icon.ico', 'shop tills keep the FactorPOS icon');
  assert.equal(pkg.build.beforePack, 'scripts/editions/check-frontend-edition.cjs');
  assert.equal(zatca.beforePack, pkg.build.beforePack, 'both shop editions check the build');
  assert.notEqual(dunch.beforePack, pkg.build.beforePack);

  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'edition-build-'));
  const file = path.join(dir, 'edition.json');
  fs.writeFileSync(file, '{"edition":"dunch"}');
  assert.doesNotThrow(() => checkFrontendEdition('dunch', file));
  assert.throws(() => checkFrontendEdition('factorpos', file), /not 'factorpos'/);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.throws(() => checkFrontendEdition('dunch', file), /'unknown' build/);

  const css = read('frontend/src/app/globals.css');
  assert.match(css, /--color-brand: var\(--edition-brand, #3248FF\);/, 'FactorPOS stays blue');
  assert.match(css, /html\[data-edition='dunch'\] \{\s*--edition-brand: #156b4f;/);
});

test('Dunch POS code is noncommercial, the rest stays MIT, and no GPL code is packed', () => {
  assert.match(read('LICENSE'), /^MIT License\s+Copyright \(c\) 2025-2026 FloCafe Contributors/);
  assert.match(read('dunch/LICENSE.md'), /^# PolyForm Noncommercial License 1\.0\.0/);
  assert.match(read('dunch/README.md'), /Required Notice: Copyright \(c\) 2026 Factor Spaces LLC/);

  const root = path.join(__dirname, '..');
  const files = fs
    .readdirSync(path.join(root, 'dunch'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(c|m)?(j|t)sx?$|\.css$/.test(entry.name))
    .map((entry) => path.join(entry.parentPath, entry.name));
  assert.ok(files.length > 0);
  for (const file of files) {
    const head = fs.readFileSync(file, 'utf8').slice(0, 300);
    assert.match(head, /SPDX-License-Identifier: PolyForm-Noncommercial-1\.0\.0/, file);
    assert.match(head, /SPDX-FileCopyrightText: 2026 Factor Spaces LLC/, file);
  }

  const dunch = require('../scripts/editions/electron-builder-dunch.cjs');
  for (const name of ['@whiskeysockets', 'libsignal']) {
    assert.ok(dunch.files.includes(`!node_modules/${name}/**`), `${name} is left out`);
  }
  const shop = JSON.parse(read('package.json')).build.files;
  assert.ok(shop.includes('!dist/dunch/**'), 'the shop apps ship without Dunch POS code');
  assert.ok(!dunch.files.includes('!dist/dunch/**'));
  assert.equal(dunch.extraMetadata.dunchTestBuild, false, 'released apps have no test setup');
  const shipped = dunch.extraResources.map((entry: { from: string }) => entry.from);
  for (const notice of ['LICENSE', 'dunch/LICENSE.md', 'LICENSING.md']) {
    assert.ok(shipped.includes(notice), `${notice} ships with the app`);
  }
});
