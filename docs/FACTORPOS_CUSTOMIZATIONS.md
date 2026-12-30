# FactorPOS customization log

This file records the intentional differences from upstream FloCafe so future
upstream merges do not silently remove FactorPOS behavior.

## Upstream baseline

- Repository: `https://github.com/FreeOpenSourcePOS/FloCafe.git`
- Release: `3.14.0` (merged 2026-11-24; first fork point `3.9.0`)
- Local upstream remote: `upstream`
- Long-lived branch: `main`
- Source and release repository (public): `https://github.com/nihalmuhammad/factorpos`

The upstream MIT license and copyright notice remain in `LICENSE`. New Dunch POS code goes
in `dunch/`, under a noncommercial license: see `LICENSING.md`.

Dunch POS connects to a store and signs in by PIN with its own code: `dunch/pos/server` (mounted in
`main/routes/index.ts`) and `dunch/pos/ui` (loaded by the setup and login pages). The shop apps are
built and packed without it.

Sales reach the dashboard without a hook in the billing code: `dunch/pos/server/bills.ts` looks for
bills whose `updated_at` moved, so every new place that changes a bill must set it (they all do).

WhatsApp orders on the screen are in `dunch/pos/ui` too: the card and menu item (`Sidebar.tsx`,
`(dashboard)/layout.tsx`), the page `/whatsapp-orders`, and Accept into the cart (`pos/page.tsx`,
`CartPanel.tsx`). Each is loaded only when `NEXT_PUBLIC_FACTORPOS_EDITION` is `dunch`.

Orders from a table's QR code skip the cart: `dunch/pos/server/tables.ts` puts them on the table's
open order through the till's own order routes and prints them. The one hook is in
`main/routes/orders.ts`: adding dishes to an order also takes the agreed online prices.

Drivers: `dunch/pos/server/drivers.ts` and `delivery-payment.ts`. The routes in front of orders,
bills, refunds and payment methods are mounted for Dunch POS only (`main/routes/index.ts`). On the
screen, a payment method with `for_delivery` (sent by Dunch POS only) stands on top for delivery
orders and is filled in (`PaymentModal.tsx`, `PrepaidCheckoutModal.tsx`); `RefundModal.tsx` follows
`refund_only_here`. The cart, held orders and retries keep `driverId`.

Shared menu: `dunch/pos/server/menu.ts`. `noteMenu` in front of products and the menu CSV notes who
changed what; the sync compares each product with what both sides last agreed on (`dunch_menu`), so
the product routes know nothing about Dunch. The POS page loads its dishes again on `dunch-menu`.

## Product identity

- Product and executable name: FactorPOS
- Application ID: `com.factorpos.desktop`
- Local data namespace: `factorpos`
- Release artifact prefix: `factorpos-`
- Existing upstream icons are temporary until FactorPOS artwork is supplied.

FactorPOS intentionally uses its own application and data identifiers. This
allows FloCafe and FactorPOS to be installed on the same computer without
sharing the live database or settings.

### Visible branding

Everything a cashier, owner or customer sees says FactorPOS, not Flo/FloCafe:

- Interface text in every locale (FloAdmin, RevFlo and the "Flo cloud" keep
  their names), the start/close splash (`main/status-messages.ts`), window and
  page titles, the PWA manifest, error dialogs and restore/backup messages.
- Printed output: the printer test title (regenerate
  `main/print/print-labels.generated.ts` after locale changes), the printed
  menu footer, and the store-name fallback on tickets and exports.
- Names the owner sees: new Google Drive folders (`<shop>_factorpos_backups`,
  `<shop>_factorpos_menu`; existing folders are found by their app tag, not by
  name), download names (`factorpos-export-*`, `factorpos-database-*`,
  `*.factorpos-template.json`), the print-queue user (`factorpos`) and the LAN
  name `factorpos.local`.
- Links: About, setup terms and the printer-help prompt point at this
  repository; the newer-database recovery opens FactorPOS releases.

Kept on purpose: internal keys and identifiers (`flo_*` settings, storage keys,
CSS classes, IPC channels, `flo.db`, `flo-backup-*` local backup files and the
`Documents/FloCafe/Backups` folder, which existing tills rely on), the signed
community tax packs ("FloCafe Community"), the FloCafe cloud and telemetry
endpoints, and the MIT copyright line in `LICENSE`.

## Saudi defaults

New installations default to:

- Country: Saudi Arabia (`SA`)
- Currency: Saudi riyal (`SAR`)
- Timezone: `Asia/Riyadh`
- Interface language: English
- Number digits: Western/Latin (`0-9`)

The Saudi country profile offers Arabic (`٠-٩`) and Latin (`0-9`) digit
preferences, with Latin selected by default. UI language, regional settings,
and tax behavior remain separate domains.

The shared source of truth for first-run defaults is
`shared/factorpos-defaults.ts`. Both the setup interface and backend setup API
consume it, and `tests/country-profile.test.ts` verifies Saudi currency,
numbers, and dates do not emit Arabic-Indic digits.

## Database migrations

FloCafe owns the numbered `MIGRATIONS` list and SQLite `user_version`.
FactorPOS schema changes go in `FACTORPOS_MIGRATIONS` in `main/db.ts`. They
are tracked by id in the `_factorpos_migrations` table, run after the
upstream list, and must be idempotent.

FactorPOS 3.9.0 to 3.9.1-beta.1 shipped its token column as numbered
migration 85, which is FloCafe's `add_inventory_movements`. On startup such a
database is backed up and moved back to v84, and the token migration is
recorded by id, so FloCafe's own 85 and later run after an upstream merge.
Covered by `npm run test:factorpos-migrations`.

## Long-history performance

Shops that bill for months slowed down because some queries read the whole
sales history on every dashboard load and at launch:

- `paymentMethodBreakdown` (dashboard daily stats, day summary, financial
  summary, Z report) splits its bill filter into "paid since the window start"
  and "still unpaid", so both halves are `paid_at` index lookups. Results are
  unchanged; the test compares them with the previous query.
- `idx_orders_type_status_completed` (FactorPOS migration
  `2026-11-24-orders-table-turn-index`) serves the dashboard's average table
  turn.
- Launch runs `PRAGMA quick_check`; the full `integrity_check` runs when the
  last clean one (setting `factorpos_last_full_integrity_check_at`) is more
  than seven days old.
- `PRAGMA optimize` runs at open (`0x10002`, `analysis_limit = 400`) and every
  six hours, so SQLite plans with real row statistics.
- Cash shifts (`main/routes/cash-closures.ts`): the X/Z drawer cash query uses
  the same exact paid_at split. Shift expected cash, shift totals and shift
  staff sales (the status bar polls the current shift every 15 seconds) read
  only bills that are unpaid or paid no earlier than seven days before the
  shift opened, instead of every bill ever made. A shift's lines are written
  while it is open or by a same-business-day tender correction, so older bills
  cannot hold them; only a PC clock that jumped back more than a week during a
  shift could break that.

The Orders page's Unpaid tab still scans history when few orders are unpaid.
Covered by `npm run test:factorpos-dashboard-performance`.

## Dine-in table choice

FloCafe 3.13.13 pre-picks the next free table for every dine-in order. Cashiers
at the pilot shop kept sending orders to that table by mistake, so FactorPOS
does not pre-pick one (both editions). The table button shows "—" until the
cashier chooses; Place Order opens the table picker while no table is chosen
(`validateOrderPreflight` in the POS page). A table that became occupied with
an empty cart is still cleared.

The table picker (`TablePickerModal`) shows up to 6 tables per row on a wide
till screen (3 on phones), so the pilot shop's 21 tables fit without scrolling.

## KOT till layout

KOT edition only (`kotTill` in `shared/edition.ts`), on unless the owner sets
Settings → POS Menu Sorting → **KOT till layout** to Off (`kot_till_layout`;
`shared/edition.ts` `kotTillLayoutOn`, sent to the POS as
`tenant.kot_till_layout`). The browser-test server turns it off so upstream
specs keep testing FloCafe's POS; `frontend/e2e/kot-till-layout.spec.ts` turns
it on.

- **Product cards:** name and price only, filled with the product's colour
  (`nameToCardColor`, the letter tile's hue, darker for white text), 5–6 per row
  (`ProductGrid` `colourCards`).
- **No customer search** on the POS top bar (`PosTopbar` `showCustomerSearch`).
- **Most sold first, automatically:** inside each category, items are ordered by
  quantity sold in the last 30 days (`GET /api/products/sales-rank`,
  `readSalesRank`; cancelled orders and voided/refunded items don't count),
  refreshed every 10 minutes (the last ranking is kept on the till, so the menu
  opens already sorted), on the POS and on the waiter app (Server App,
  `/api/products/sales-rank`). It isn't a Settings choice
  (`POS_ITEM_SORT_CHOICES`); Settings shows "Most sold first (automatic)" while
  the layout is on, and the owner's chosen order applies again when it's off
  (`readPosSortSettings(settings, mostSoldFirst)`).
- **Sold out page** (`/sold-out`, `main/services/sold-out.ts`, table `sold_out` from
  `2026-12-30-sold-out`): staff who may take orders switch a dish or one size off and on.
  A sold-out dish is grey on the POS and opens "Is it available again?"; a waiter phone
  can't add it (other screens follow within about 30 seconds). Off by default on shop tills
  (`sold_out_page`, Settings, POS Workflow), always on in Dunch POS (`soldOutOn` in
  `shared/edition.ts`). "Active" stays for dishes that are no longer sold. The server does
  not refuse a sold-out dish in an order. Covered by `npm run test:factorpos-sold-out`.
- **Order type tabs:** Dine in (blue) / Takeaway (green) / Express (red), no
  Delivery or Online (`KotOrderTypeTabs`). Place Order takes the tab's colour.
  The chosen tab stays after a sale (`cart.keepOrderType`).
- **Express:** a takeaway sale with `cart.express`; it always uses the pay-first
  checkout (`shouldTakePaymentNow`), even on a pay-later till, is never left
  open to pay later and needs no table. The cart itself can be held by name
  and comes back on Express (owner decision 2026-12-08). Recorded and printed
  as Takeaway; the pay screen's badge says Express.
- **Typed quantity:** the cart quantity is a number box (`ItemQuantityControl`
  `typeWholeQuantity`): type 15 and press Enter or tap away. Whole units, at
  least 1; − / + stay.
- **Cash – exact:** a big button on the pay-first screen pays the exact total in
  cash and finishes. Enter/Space still never confirm a payment.

## Checkout speed

A pay-first bill took about 17 seconds on a pilot till; about 10 of them were
printing.

Both editions (`fastCheckout` in `shared/edition.ts`). It started ZATCA-only;
on the KOT till FloCafe 3.14's checkout (#1563) kept the pay screen open through
both prints and then waited for Done, where FactorPOS v3.9.1 had closed it at
once, so the KOT edition got it too (December 2026).

- Windows USB/spooler prints (`main/printers/windows-raw-print-helper.ts`)
  compile the C# winspool helper once, save it as a DLL in the per-user temp
  folder (named by a hash of its source) and only load it on later prints. A
  missing or damaged DLL falls back to the in-memory `Add-Type` compile. The
  WMI printer and port lookups run only after a failed print, since they only
  feed diagnostics and the TCP queue bypass. The success log line records the
  print time and whether the helper was saved, cached or compiled.
  `.github/workflows/factorpos-windows-print.yml` runs the real helper on
  Windows (`npm run test:factorpos-windows-print-helper`).
- The pay-first checkout (`handlePrepaidCheckout` in the POS page) returns once
  the payment is saved; the KOT and then the receipt print in the background.
  A failed print keeps the red card on the POS screen, names the order and
  offers Reprint; a validation refusal on the next sale does not replace it,
  and a print failure never feeds payment recovery.
- `PrepaidCheckoutModal` takes `closeWhenNothingToShow`: with no change due, no
  customer to share with and no loyalty points, it closes straight after the
  payment instead of waiting for Done.
- Both editions compile the Windows print helper at startup (5 s after launch,
  in the background; `warmUpWindowsPrintHelper`) when it isn't saved yet, so
  the first print of the day doesn't wait for it.
- `PaymentModal` (paying a table's open bill) takes the same
  `closeWhenNothingToShow`: it finishes as if Done was pressed, so the bill
  prints straight away.

## No FloCafe cloud

Inside the app (Electron) FactorPOS sends nothing to FloCafe: no cloud sync or
relay (`blue.flopos.com`), no cloud account recovery, no telemetry
(`telemetry.flopos.com`). `main/services/flo-cloud.ts` cuts these off where
they reach the network (`trackedFetch` and the relay socket in
`cloud-sync.ts`, the two sends in `telemetry.ts`); the code itself is kept so
upstream merges stay small. PostHog analytics needs a project token and
`factorpos-release.yml` passes none, so it sends nothing. Plain-Node test runs are not cut off, so upstream's
cloud tests still cover that code. Google Drive backups, FactorPOS updates and
the FactorPOS support relay are separate and keep working. Cloud screens still
show, but connecting fails with "FloCafe cloud is disabled".

## Printing

- Per-printer **Print QR as image** (`printers.qr_image`, FactorPOS migration
  `2026-12-07-printer-qr-image`, ZATCA edition only in Settings): the Saudi bill
  sends its ZATCA QR as a picture (GS v 0, full paper width, QR centred, split
  into the profile's band height) instead of the printer's own QR command
  (GS ( k). For printers whose firmware stalls on a signed QR (tags 1–9, several
  hundred bytes): the bill stops where the QR starts and the printer needs
  switching off and on. Off by default, so other tills keep the QR command.
- Per-printer **Text only (faster)** (`printers.text_only`, FactorPOS migration
  `2026-12-03-printer-text-only`): no line is printed as an image. Lines the
  printer cannot print as text follow the profile's text rules: amounts print
  as SAR, other Arabic lines are left out, and a bill whose item rows contain
  Arabic is refused, as on a text-only printer. Off by default; meant to be
  tried on a till before use.
- **Order type on the Saudi invoice**: a bold, double-height line under Order No:
  Dine in / محلي, Takeaway / سفري, Delivery / توصيل (Online / أونلاين). English
  only where the printer cannot print Arabic. Thermal (`main/printers/document-saudi.ts`)
  and browser (`frontend/src/lib/printer/saudi-web-print.ts`) both use
  `shared/print/saudi-order-type.ts`.
- **Delivery block on the Saudi invoice**: a delivery order's invoice prints
  "DELIVER TO / التوصيل إلى" with the customer's name, phone and address in bold,
  so the invoice can go with the food. The order's address wins over the saved
  one; the name and phone follow the receipt settings (phone shows on delivery
  orders by default, in full). Other order types keep the plain Customer line.
- The order type and delivery block are printed text only: the signed invoice
  XML, its hash and the QR do not carry them.
- **Auto-print delivery slip** (per till, Settings → Printers, off by default,
  `autoPrintDeliverySlip` in the POS settings store): delivery orders print the
  driver's slip without a tap, after payment on pay-first tills and when the
  order is placed on pay-later tills (and when a scheduled delivery is released).
  A failed slip never blocks the sale; Orders → Print delivery slip reprints it.

## Customer delivery address

- On a delivery order, picking a customer (or switching to Delivery with a
  customer picked) fills an empty delivery address with the customer's saved
  address; a typed address is never overwritten (`withSavedAddress` in
  `frontend/src/store/cart.ts`).
- The first delivery address typed for a customer with no saved address is
  saved on the customer when the order is created (`rememberFirstDeliveryAddress`
  in `main/routes/orders.ts`). A saved address is never replaced, and an address
  over the customer-address length limit is not saved.

## Customer import (CSV)

- Customers → Import (both editions) adds customers in bulk from a CSV file
  (`CustomerImportDialog`, `POST /api/customers/import`,
  `main/services/customer-import.ts`). Owner and manager only
  (`customers.maintenance`).
- A `name` column is required; `phone`, `email`, `address` and `notes` are
  optional. Common English and Arabic headings (Mobile, الجوال, العنوان …) are
  understood. Phones without "+" or with "00" are read as international numbers.
- The file is checked first and nothing is saved until the owner confirms. A
  row whose phone is already on file (active or not), a repeat in the file, a
  missing name, a bad phone or an over-long value is skipped and listed with
  its reason. Existing customers are never changed.
- Reuses the menu import's CSV parser (`parseCSV`, exported from
  `main/routes/menu-csv.ts` with optional size limits: 5 MB / 50,000 rows here).

## Hold and recall any order

- Both editions, both till types. FloCafe holds only a dine-in cart on a table
  of a pay-later till; FactorPOS holds any cart (Hold button left of Place
  Order, or F8). Holding makes no order, bill, invoice number, KOT or ZATCA
  document.
- Pay-first tills hold at once by name: the attached customer as
  "Name · phone", else "Takeaway 3", "Delivery 2" (`hold_number`, lowest free
  number per order type). A cart with a table is held on that table.
- Pay-later tills hold on the cart's table, or open the table picker in hold
  mode (a free table holds at once; an occupied or already-held table is
  refused).
- `held_orders` (`2026-12-08-held-orders-any-order`) has an optional
  `table_id` (one hold per table, partial unique index), `order_type` (old rows
  `dine_in`), `express`, `label`, `hold_number` and the delivery fields. A recalled hold
  comes back with its own order type and customer.
- POS top bar: "Held" with a count (hidden at zero) opens the held-orders list
  (`HeldOrdersDialog`): recall (asks to hold a non-empty cart first) and delete.
- Upstream difference: a second hold on a held table is refused (`409`)
  instead of replacing the stored cart.
- Shift close lists how many holds are still open; holds are never deleted.
- Express carts (KOT till) can be held: always by name (never on a table),
  and recall reopens them on Express (`held_orders.express`).

## Google Drive backups

- The release build gets the owner's Google OAuth Desktop client from the
  `GOOGLE_DRIVE_CLIENT_ID` / `GOOGLE_DRIVE_CLIENT_SECRET` repository secrets
  (`factorpos-release.yml`, stamped into `dist/google-drive-client.json`). Without
  them the release still ships with a warning, and the Drive card says the
  integration is not configured. Setup: `docs/google-drive-setup.md`; publish the
  consent screen to production so sign-ins don't expire after 7 days.
- Each till's backup folder is named `<shop>_factorpos_backups`. Only the visible
  name changed: the hidden marker (`flo_destination_kind: 'flocafe'`) is kept so
  tills still find folders they created before.

## Releases and updates

- Shop PCs update from this repository's GitHub Releases, built by
  `.github/workflows/factorpos-release.yml` on `v*` tags (stable `vX.Y.Z`,
  pilot `vX.Y.Z-beta.N`). Upstream's `release.yml` is left as is and listens
  only for tags starting with a digit.
- The release builds the installers alongside the tests and publishes only
  when both pass. It doesn't re-run the core test suite when `CI` on `main`
  already passed it for the tagged commit
  (`scripts/factorpos-release/ci-evidence.cjs`); otherwise it runs the suite
  in four shards. Pinned in `tests/factorpos-customizations.test.ts`.
- Installing an update first takes a database backup and cancels the install
  if the backup fails (`backupBeforeInstall` in `main/updater-shutdown.ts`).
- Steps and rollout: `docs/FACTORPOS_RELEASES.md`.

## Upstream merges

- `tests/factorpos-customizations.test.ts` pins every customization in this
  file and runs first in `npm test`. Add a check whenever you add a
  customization.
- `.github/workflows/factorpos-upstream-sync.yml` proposes FloCafe updates as
  a pull request (or an issue when the merge conflicts) when the owner runs it;
  it has no schedule. See
  `docs/FACTORPOS_UPSTREAM_UPDATES.md`.
- The language picker keeps `de, en, es, fa, fil, fr, pt, tr`; new FloCafe
  languages are merged with `selectable: false`.
- `.github/workflows/full-cross-platform-matrix.yml` (FloCafe renamed it from
  `nightly-release.yml`) is manual-only in FactorPOS.
- Customer day token: `generateTokenNumber()` in order creation
  (`main/routes/orders.ts`), reset by the day close (`main/routes/cash-closures.ts`),
  shown on the dashboard, order cards and the compact ORDER NOTE (thermal and browser).
- Bill formats (Settings → Printers → Bill Template) follow the setting on every print
  path. Compact is the FactorPOS token ORDER NOTE; Classic is FloCafe's bill. Earlier
  FactorPOS builds forced compact on browser printing, so the FactorPOS migration
  `2026-11-24-bill-template-compact-default` moves a core `classic` setting to
  `compact` once on shops that already have orders (a fresh install keeps FloCafe's
  default; pack and custom formats are left alone).
- Saudi Tax Invoice (core template `saudi`): a simplified tax invoice with seller name,
  VAT number, the Arabic and English title, invoice number and date, items, amount
  before VAT, VAT and total with VAT, and the ZATCA QR (TLV tags 1–5,
  `shared/print/zatca-qr.ts`). Thermal: `main/printers/document-saudi.ts` (native
  ESC/POS QR; Arabic labels print through raster mode or Arabic shaping, and are left
  out on text-only printers). Browser: `frontend/src/lib/printer/saudi-web-print.ts`,
  with the QR image from `GET /api/bills/:id/zatca-qr`. Direct-USB (WebUSB) printers
  use system print for this format. A bill with a signed ZATCA invoice prints that
  invoice's QR (tags 1–9) and issue time (`main/services/zatca/receipt.ts`), with a
  simulation banner while signing in simulation. A bill without one prints the
  "NOT A TAX INVOICE - PREVIEW" banner (`ZATCA_PREVIEW_ONLY`): shops already on ZATCA
  integration e-invoicing must keep issuing tax invoices from their compliant system
  until production. Only the Saudi renderers read the signed invoice; classic and
  compact bills are unchanged.
- Editions (`shared/edition.ts`, `main/edition.ts`, `frontend/src/hooks/useEdition.ts`):
  `factorposEdition` in the packaged package.json, `kot` by default and `zatca` in the
  installer built with `scripts/editions/electron-builder-zatca.cjs`. The edition decides
  the bill formats (`effectiveBillTemplateValue` / `isEditionBillTemplate` in
  `main/services/print-templates.ts`, read in `main/routes/settings.ts` and
  `main/routes/printers.ts`), the token on the order screens, and every ZATCA feature
  (`activeZatcaEnvironment`, the `/api/zatca` routes, the reporting worker, sidebar,
  alert bar and settings card). Kitchen KOT printing is the same in both.
- ZATCA fiscal records (`main/services/zatca-fiscal.ts`, FactorPOS migration
  `2026-11-24-zatca-fiscal-records`): off unless `zatca_environment` is `simulation`
  or `production`. Each environment has its own chain (counter/ICV and previous hash);
  migration `2026-12-02-zatca-chain-per-environment` rebuilt the fiscal tables for it.
  Hooks: `recordFiscalInvoiceIfPaid` in `main/routes/bills.ts` (four paid paths) and
  `recordRefundCreditNote` in `main/services/refund.ts`. Keep these hooks when merging
  FloCafe changes to payments, settlement, split recalculation or refunds.
- ZATCA engine (`main/services/zatca/`): invoice and credit note XML, hash, signature,
  XAdES and QR; signing happens inside `recordPaidBillInvoice` and
  `recordRefundCreditNote`. Depends on `@noble/curves` 1.9.7 because Electron's
  BoringSSL has no secp256k1 (pinned; 2.x is ESM-only). FactorPOS migration
  `2026-11-24-zatca-credentials` adds the till's signing credential table.
- ZATCA onboarding (`main/services/zatca/csr.ts`, `fatoora.ts`, `onboarding.ts`,
  routes in `main/routes/zatca.ts` mounted at `/api/zatca` in `main/routes/index.ts`):
  CSR built natively (byte-identical to the SDK's), OTP → compliance CSID, compliance
  checks of a sample invoice, credit note and debit note, production CSID. Keys and API
  secrets are encrypted with Electron safeStorage; FactorPOS migration
  `2026-11-24-zatca-onboarding` adds `zatca_onboarding` and the CSID columns on
  `zatca_credentials`. The settings card (`frontend/src/components/settings/ZatcaSettingsCard.tsx`)
  sits on the Tax tab for Saudi shops and carries its own English and Arabic text
  (`zatca-text.ts`) rather than adding keys to every FloCafe locale.
- ZATCA go-live: `POST /api/zatca/onboarding` takes `environment` (production uses the
  FATOORA core API and always secure storage). `PUT /api/zatca/environment` accepts
  `production` only with `confirm: true`, VAT and seller checks, and an active
  production credential; it records `zatca_live_since`, after which `simulation` is
  refused (off and back on stays live). A refund of a bill sold in simulation is refused
  while live (`zatca_original_invoice_other_environment`); a refund of a live bill always
  issues a live credit note, even while issuance is switched off.
- ZATCA reporting (`main/services/zatca/reporting.ts`, `reporting-worker.ts`):
  `enqueueReport` runs inside `recordPaidBillInvoice` and `recordRefundCreditNote`; the
  worker starts after the local backup in `main/index.ts` and stops in the shutdown
  list. Review page `frontend/src/app/(dashboard)/zatca/page.tsx` (sidebar item
  `nav.zatca`, route permission `reports.view` in `AuthGuard.tsx`, Saudi shops only) and
  the deadline bar `ZatcaReportingAlert` in the dashboard layout.
- First-run setup preselects Saudi Arabia, SAR and Asia/Riyadh, and lists the selected
  country first (`frontend/src/lib/factorpos-setup.ts`); FloCafe pins India and Argentina
  to the top, which hid the Saudi tick and made India a one-click mistake. FloCafe 3.14 no
  longer has a default country; FactorPOS keeps the preselection, and the owner
  still sees and can change it.
- Email Error Log was removed (2026-12-02): Submit Ticket carries the sanitized log, so
  there is no second, unaddressed route for logs to leave the till.
- Support-ticket subjects say FactorPOS (`frontend/src/lib/operation-failure.ts`).
- Google Drive failures write one line to the app log (`noteDriveFailure` in
  `main/services/google-drive.ts`: code, HTTP status, provider text with tokens cut),
  and every ticket's diagnostics carry a `google_drive` block (last error, last attempt,
  last failure; never the account email). Before this a "Drive failed" ticket had no
  reason in it, because Drive kept only a code in settings.
- Google Drive backup uploads have no time limit as a whole (FloCafe gave the whole upload
  30 seconds, which cut off any real database on a shop connection and showed "unknown").
  An upload stops only after `DRIVE_UPLOAD_STALL_MS` (2 minutes) with no bytes sent, and a
  stalled upload is reported as `offline`, so it is retried instead of left as "unknown".
- Submit Ticket goes to the owner's Google Apps Script web app, which emails the
  address in its `NOTIFY_EMAIL` script property (never in this repository) and logs
  the ticket in a Sheet and Drive
  (`main/services/factorpos-ticket-relay.ts`, receiver and setup in
  `scripts/support-ticket-apps-script/`). Tickets stay in FloCafe's
  `support_ticket_outbox`, so the queue, retries and Support-screen status are
  FloCafe's; FloCafe's cloud flush stands down while the relay is configured.
  The release workflow stamps the URL and secret from repository secrets and
  refuses to build without them. Covered by `npm run test:factorpos-ticket-relay`.
  Dunch POS uses the same screen and queue, but sends to Dunch
  (`dunch/pos/server/tickets.ts`, `npm run test:dunch-pos-tickets`).

## Still pending

- FactorPOS logo, icons, and final color palette
- Windows publisher identity and code-signing certificate (installers ship
  unsigned for now; see `docs/FACTORPOS_RELEASES.md`)
- Physical receipt/KOT printer verification on the pilot Windows PC
