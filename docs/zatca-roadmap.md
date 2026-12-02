# FactorPOS ZATCA roadmap

Status: pilot. The ZATCA edition issues simulation invoices at one pilot shop
(onboarded to simulation 2026-12-01) and can go live (production) from Settings → Tax. Go live at a shop only after its production onboarding and a
VAT adviser's check; see phase 8.

## Decisions

| Decision | Choice | Date |
| --- | --- | --- |
| Who signs and reports invoices | FactorPOS itself (our own EGS), no third-party provider | 2026-11-24 |
| Where the ZATCA code lives | Inside FactorPOS (main repo), switched off by default (`zatca_environment = disabled`) | 2026-11-24 |
| Front end | The existing FactorPOS / FloCafe POS screens | 2026-11-24 |
| Back end | ZATCA services in the FactorPOS main process: signing at sale time, a background reporting worker, and reports | proposed 2026-11-24 |
| FactorPOS database changes | Name-tracked `FACTORPOS_MIGRATIONS`; never upstream `user_version` numbers | 2026-11-24 |

### Why the back end runs inside FactorPOS on the shop PC

A simplified (B2C) invoice must be signed, given its QR code and handed to the
customer at the moment of sale, even when the internet is down. Only the
reporting step (sending the signed XML to FATOORA) can wait, and it must happen
within 24 hours. So signing has to be local and in the same database
transaction as the payment. The reporting worker runs in the same process and
retries in the background. A separate cloud back end would stop sales whenever
the shop lost internet.

## What ZATCA requires (checked 2026-11-24)

- Specifications: the XML Implementation Standard and Data Dictionary are still
  the versions dated 19 May 2023. ZATCA's specifications page was updated on
  12 Jan 2026, but no newer standard is listed.
- SDK: the official download page shows no version label (page updated
  28 May 2025). The earlier prototype validated against SDK 3.4.8. Download the
  current SDK again before signing work starts and record its version here.
- SDK rule changes that matter for a restaurant POS:
  - 3.4.0 (Mar 2025): BR-KSA-98 warns when a simplified invoice is reported
    more than 24 hours after it was issued. The reporting worker must report
    well inside 24 hours and show anything that is getting close.
  - 3.4.1 (Mar 2025): BR-KSA-EN16931-06, no charges on the net price.
  - 3.4.2 (Jun 2025): new exemption codes and BR-KSA-99 (warning for an empty
    buyer VAT number; relevant only to B2B).
  - 2024: QR code limit raised from 700 to 1,000 characters (BR-KSA-CL-14).
- Waves: wave 24 (turnover above SAR 375,000) had to integrate by
  30 June 2026. Wave 25 (above SAR 187,500 in any year 2022–2025) must
  integrate by 1 February 2027. Confirm which wave each shop's VAT number is in.
- Unchanged core rules: UBL 2.1 XML, invoice counter (ICV), previous invoice
  hash (PIH), ECDSA cryptographic stamp, 9-tag QR on the printed receipt,
  report B2C within 24 hours, never edit or delete an issued invoice (corrections
  use credit or debit notes).

Sources: ZATCA [e-invoice specifications](https://zatca.gov.sa/en/E-Invoicing/SystemsDevelopers/Pages/E-Invoice-specifications.aspx),
[SDK download](https://zatca.gov.sa/en/E-Invoicing/SystemsDevelopers/ComplianceEnablementToolbox/Pages/DownloadSDK.aspx),
[EY on wave 25](https://taxnews.ey.com/news/2026-1705-saudi-arabia-announces-25th-wave-of-phase-2-e-invoicing-integration),
[ClearTax SDK change list](https://www.cleartax.com/sa/zatca-updates) (secondary).
Recheck the official pages before each phase; this is not tax advice.

## Phases

### 0. Foundations — done 2026-11-24

- FactorPOS-owned migrations moved to their own name-tracked list.
- Shop databases at FactorPOS v85 are moved back to v84 (with a backup) so
  FloCafe's own migration 85 and later still run.
- Earlier ZATCA fork history kept as local branch `archive/zatca-fork-3.9.0`.

### 1. Catch up with FloCafe (3.9.0 → 3.14.0) — merged on branch, not released

- Merged FloCafe 3.14.0 on branch `update/flocafe-3.14.0` (2026-11-24),
  following [FACTORPOS_UPSTREAM_UPDATES.md](FACTORPOS_UPSTREAM_UPDATES.md).
- Brings FloCafe's document-tax rounding fixes, delivery features, per-staff
  cash sessions and Excel (`exceljs`) report exports (daily sales, daily
  invoices, customer sales), which the ZATCA work builds on.
- FloCafe now ships an Arabic translation (`ar`). FactorPOS keeps the UI picker
  unchanged, but Arabic labels are available for the bilingual receipt (phase 7).
- Still to do: pilot test on one shop PC (real printers, an upgrade of a real
  v85 database copy) before the other shops.

### 2. Monthly VAT invoice report (Excel) — built on branch `feat/monthly-vat-invoice-report`

Can ship before signing exists, because it reads paid bills and refunds.
Details: [monthly VAT invoice report](reference/daily-sales-export.md#monthly-vat-invoice-report-factorpos).

- Owner screen (Dashboard export menu): download `.xlsx` for the month of the selected period.
- Sheet "Invoices": one row per invoice. Columns: invoice number, date and time
  (Asia/Riyadh), order number and token, payment method, amount before VAT,
  VAT 15%, total with VAT, discount. Later columns, once ZATCA is on: ICV, UUID,
  ZATCA status (reported / warning / rejected / pending), reported at.
- Sheet "Credit notes": one row per refund, with the original invoice number.
- Sheet "Summary": totals for the month, by day, by payment method; output VAT
  minus credit-note VAT.
- Money computed in halalas (integers), shown with 2 decimals. Arabic and
  English headers.
- Tests: rounding against bill totals, month boundaries in Asia/Riyadh,
  business day vs calendar day, refunds in a later month.

### 3. Fiscal records — built on branch `feat/zatca-fiscal-records`

- Done: `zatca_environment` setting (`disabled` by default, `simulation`;
  `production` refused until signing and reporting exist). Each bill that becomes
  fully paid gets one frozen, numbered simplified-invoice record in the same
  transaction as the payment (normal payment, exact-balance settlement, zero-total
  and split recalculation). Each refund gets a credit note linked to that invoice;
  a refund on a bill with no invoice record is refused while issuance is on.
  Records cannot be edited or deleted (database triggers), the counter only moves
  forward, and an issued zero-total bill cannot be recalculated. Bill responses
  carry a read-only `fiscal` status once issuance has been on.
- Left: the fork's driver-collection work, to be fitted around FloCafe's own
  delivery features rather than added as a second delivery model. Payment-method
  corrections on issued bills are decided with signing (phase 4).

### 4. ZATCA engine — built on branch `feat/zatca-engine`

- Done: frozen fiscal record → UBL 2.1 simplified invoice or credit note
  (`main/services/zatca/xml.ts`, `document.ts`); invoice hash, ECDSA (secp256k1)
  signature, XAdES signed properties and the 9-tag QR (`signing.ts`), all computed in
  FactorPOS with no Java. Each paid bill or refund is signed in the same transaction;
  the ICV is the fiscal counter and the PIH the previous document's hash. Issuance is
  refused without a signing credential (`zatca_credentials`, key encrypted with
  Electron safeStorage), with incomplete seller details (`zatca_seller_*` settings), or
  while an earlier document is unsigned.
- Electron's BoringSSL has no secp256k1, so the curve maths uses `@noble/curves`
  1.9.7 (MIT); hashing and certificate parsing use Node's crypto.
- Checked with ZATCA's SDK 3.4.8 (built 2025-12-21; the public download page still
  serves 3.0.8, so get 3.4.8 or newer from the FATOORA developer portal): XSD, EN,
  KSA, QR, signature and PIH pass for invoices, credit notes and chains, including
  documents produced through the POS. The SDK runs on development machines only
  (`.local-tools/zatca-sdk`); CI runs the same tests with a throwaway credential.
- Left: debit notes for real sales (the XML supports them; onboarding uses one);
  non-standard-rated lines (refused for now); payment-method corrections on issued bills.

### 5. Onboarding and keys — built on branch `feat/zatca-onboarding`

- Done: Settings → Tax → ZATCA card (Saudi shops): structured seller details (CR
  number, address, branch, business category), onboarding with a FATOORA simulation
  OTP, and the switch that turns simulation invoices on.
- Onboarding (`main/services/zatca/onboarding.ts`): new secp256k1 key and CSR
  (`csr.ts`, byte-identical to SDK 3.4.8's `fatoora -csr`), compliance CSID, ZATCA
  checks of a sample simplified invoice, credit note and debit note, then the
  production CSID becomes the till's signing credential with its API secret and
  expiry. Each step is saved; a failed step resumes without a new OTP. A new OTP on an
  active till renews the certificate (the old one is kept, inactive).
- Keys and API secrets are encrypted with Electron safeStorage (DPAPI on Windows);
  onboarding refuses to start when secure storage is unavailable.
- Checked end to end against ZATCA's developer-portal sandbox (2026-11-24): CSR
  accepted, all three samples PASS with no warnings, production CSID issued. CI uses a
  local stand-in for FATOORA; with the SDK installed the samples are also SDK-validated.
- Done (2026-12-02): production onboarding with an OTP from the FATOORA portal
  (`environment: 'production'`, FATOORA core API, `ZATCA-Code-Signing` template). Keys
  and API secrets must be in secure storage; plain test keys are refused for production.
  A till may go straight to production; simulation is optional.
- Left: a renewal reminder before expiry; the FATOORA `PATCH /production/csids` renewal
  path if ZATCA requires it.

### 6. Reporting — built on branch `feat/zatca-reporting`

- Decided 2026-11-24: reporting is automatic and cannot be switched off; the
  accountant reviews the day's invoices afterwards and can send waiting invoices or
  retry failed ones by hand.
- Done: every signed invoice and credit note gets a `zatca_reporting_jobs` row in the
  transaction that records it (`main/services/zatca/reporting.ts`). A worker
  (`reporting-worker.ts`, started with the app) sends due rows every minute to
  `POST /invoices/reporting/single`. No verdict (offline, ZATCA down, rate limit,
  refused credentials, no API secret) → retried after 1, 2, 4 … minutes, at most an
  hour apart. ZATCA's verdict is stored: reported, reported with warnings, or
  rejected (not resent automatically).
- Alerts (BR-KSA-98): a bar across the dashboard when a document has waited over
  12 hours, is past 24 hours, or was rejected.
- ZATCA invoices page (sidebar, Saudi shops, `reports.view`): one day's documents
  with ZATCA's verdict and messages, day totals, send waiting now, send one again,
  mark the day reviewed (who and when). Corrections go through refunds, which issue
  and report a credit note.
- Checked against ZATCA's developer-portal sandbox (2026-11-24): a FactorPOS-signed
  invoice is `REPORTED` (200), a resend also returns 200, a wrong hash is rejected
  (400 with ZATCA's errors), wrong credentials give 401.
- Done (2026-12-02): production reporting. Each job is sent with its own environment's
  client and credential, so simulation documents still waiting when a till goes live
  finish on simulation. On the go-live day the review page tags simulation rows and
  counts only live invoices in the day totals.
- Left: the review day follows the calendar issue date, not the 4:00 business-day close.

### 7. Receipt — first part built on branch `feat/monthly-vat-invoice-report`

- Done: "Saudi Tax Invoice" bill format, a bilingual Arabic/English simplified
  invoice with the QR (tags 1–5) on thermal and browser printing, and the Bill Template
  setting honoured on every print path.
- Done (branch `feat/zatca-signed-receipt`): when the bill has a signed ZATCA invoice,
  the Saudi bill prints that invoice's stored QR (tags 1–9) and its IssueDate/IssueTime,
  with a "SIMULATION - NOT A TAX INVOICE" banner while signing in simulation and no
  banner in production. Bills without one keep the preview QR and banner. The thermal
  QR module shrinks only when the signed QR would not fit (58 mm); other bill formats
  are untouched.
- Left: test prints on the pilot 80 mm and 58 mm printers and a scan with ZATCA's VAT
  app; direct-USB (WebUSB) byte layout.

### 8. Pilot and going live — go-live built on branch `feat/zatca-production-go-live`

- Done (2026-12-02): Settings → Tax → "Go live with ZATCA (production)": production
  OTP onboarding, then a Go live button (confirmation required).
- Own chain per environment: migration `2026-12-02-zatca-chain-per-environment`
  rebuilds `zatca_fiscal_sequence` (one row per environment) and makes the fiscal
  document counter unique per environment, keeping every simulation document, its
  reporting job and the no-delete/frozen triggers (backup first, as for every
  migration). The first live invoice is ICV 1 with ZATCA's first PIH.
- One way: going live records `zatca_live_since`. The till can switch invoices off and
  on again (live), but never back to simulation. A refund of a bill sold in simulation
  is refused while live: refund it the way the shop refunded before going live. A
  refund of a live bill always issues a live credit note, even while invoices are off.
- Left: simulation at the pilot shop until the owner is ready, VAT adviser review, then
  production at one shop before the rest; test prints and a VAT-app scan of a live QR.
