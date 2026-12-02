/**
 * FactorPOS: ZATCA fiscal records (roadmap phase 3).
 *
 * When ZATCA issuance is switched on (`zatca_environment`), every bill that becomes
 * fully paid gets one frozen, numbered simplified-invoice document, and every refund
 * gets a simplified credit note linked to that invoice. Both are written in the same
 * database transaction as the payment or refund. The invoice counter only moves
 * forward and never skips. Signing and reporting (phases 4–6) build on these rows.
 *
 * While the setting is 'disabled' (the default) nothing here writes anything.
 *
 * Simulation and production each have their own chain: counter (ICV) and previous
 * invoice hash (PIH) follow the documents of the same environment only, so a till's
 * first live invoice is ICV 1 with ZATCA's first PIH whatever it issued in simulation.
 */
import { randomUUID } from 'crypto';
import { getDatabase, now } from '../db';
import { getCurrencyMinorUnitFactor } from '../countries';
import { loadSigningCredential } from './zatca/credentials';
import { creditNoteInput, invoiceInput, ZatcaDocumentError } from './zatca/document';
import { FIRST_PREVIOUS_INVOICE_HASH, signZatcaDocument } from './zatca/signing';
import type { ZatcaDocumentInput } from './zatca/xml';
import { enqueueReport } from './zatca/reporting';
import { currentEdition } from '../edition';
import { editionFeatures } from '../../shared/edition';

type Database = ReturnType<typeof getDatabase>;

export type ZatcaEnvironment = 'simulation' | 'production';

export type FiscalIssuanceStatus = 'not_issued' | 'recorded' | 'signed' | 'review';

export interface FiscalBillStatus {
  documentId: string | null;
  counter: number | null;
  environment: string | null;
  issuanceStatus: FiscalIssuanceStatus;
  reportingStatus: string | null;
  creditNotes: number;
}

export class FiscalConflictError extends Error {
  readonly statusCode = 409;
  readonly code: string;
  /** Read by the refund route to tell the POS which refusal this is. */
  readonly diagnosticCode: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'FiscalConflictError';
    this.code = code;
    this.diagnosticCode = code;
  }
}

export function setting(db: Database, key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
    | { value: string | null }
    | undefined;
  return String(row?.value ?? '').trim();
}

function hasFiscalTables(db: Database): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'zatca_fiscal_documents'",
      )
      .get(),
  );
}

/** The active ZATCA environment, or null when issuance is switched off. */
export function activeZatcaEnvironment(db: Database): ZatcaEnvironment | null {
  // The KOT edition never issues ZATCA documents, whatever the stored setting says.
  if (!editionFeatures(currentEdition()).zatca) return null;
  if (!hasFiscalTables(db)) return null;
  const value = setting(db, 'zatca_environment') || 'disabled';
  if (value === 'disabled') return null;
  if (value === 'simulation') return 'simulation';
  if (value === 'production') return 'production';
  throw new FiscalConflictError(
    `Unknown ZATCA environment "${value}"`,
    'zatca_environment_invalid',
  );
}

function nextCounter(db: Database, environment: ZatcaEnvironment): number {
  db.prepare(
    'INSERT OR IGNORE INTO zatca_fiscal_sequence (environment, last_counter) VALUES (?, 0)',
  ).run(environment);
  db.prepare(
    'UPDATE zatca_fiscal_sequence SET last_counter = last_counter + 1 WHERE environment = ?',
  ).run(environment);
  return (
    db
      .prepare('SELECT last_counter FROM zatca_fiscal_sequence WHERE environment = ?')
      .get(environment) as { last_counter: number }
  ).last_counter;
}

function toMinor(value: unknown, factor: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n * factor) : 0;
}

export function sellerSnapshot(db: Database) {
  return {
    name: setting(db, 'business_name'),
    vat_number: setting(db, 'tax_registration_number'),
    address: setting(db, 'business_address'),
    country: setting(db, 'country'),
    timezone: setting(db, 'timezone'),
    // ZATCA's structured seller address and commercial registration (CRN).
    crn: setting(db, 'zatca_seller_crn'),
    street: setting(db, 'zatca_seller_street'),
    building_number: setting(db, 'zatca_seller_building_number'),
    district: setting(db, 'zatca_seller_district'),
    city: setting(db, 'zatca_seller_city'),
    postal_code: setting(db, 'zatca_seller_postal_code'),
  };
}

/** Local signing time (Asia/Riyadh unless the shop has another zone): yyyy-MM-ddTHH:mm:ss. */
export function signingTime(timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone || 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}:${get('second')}`;
}

/**
 * Before a new fiscal document: every earlier one in the same environment must be signed
 * (the hash chain needs the previous hash), and the till must hold a signing credential
 * for that environment.
 */
function prepareSigning(db: Database, environment: ZatcaEnvironment) {
  if (
    db
      .prepare(
        "SELECT 1 FROM zatca_fiscal_documents WHERE environment = ? AND status != 'signed' LIMIT 1",
      )
      .get(environment)
  ) {
    throw new FiscalConflictError(
      'An earlier ZATCA document is not signed yet, so no new invoice can be issued. Ask a manager to review it.',
      'zatca_unsigned_document_pending',
    );
  }
  let credential;
  try {
    credential = loadSigningCredential(db, environment);
  } catch (error) {
    throw new FiscalConflictError(
      `The ZATCA signing key could not be used: ${(error as Error).message}`,
      'zatca_credential_unusable',
    );
  }
  if (!credential) {
    throw new FiscalConflictError(
      'This till has no ZATCA signing certificate yet. Finish ZATCA onboarding before issuing invoices.',
      'zatca_credential_missing',
    );
  }
  const previous = db
    .prepare(
      'SELECT invoice_hash FROM zatca_fiscal_documents WHERE environment = ? ORDER BY counter DESC LIMIT 1',
    )
    .get(environment) as { invoice_hash: string | null } | undefined;
  return { credential, previousInvoiceHash: previous?.invoice_hash || FIRST_PREVIOUS_INVOICE_HASH };
}

/** Builds and signs the document; ZATCA rule problems become 409 refusals. */
function signDocument(
  build: () => ZatcaDocumentInput,
  credential: ReturnType<typeof prepareSigning>['credential'],
  timezone: string,
) {
  let input: ZatcaDocumentInput;
  try {
    input = build();
  } catch (error) {
    if (error instanceof ZatcaDocumentError)
      throw new FiscalConflictError(error.message, error.code);
    throw error;
  }
  return signZatcaDocument(input, credential, signingTime(timezone));
}

function billCurrency(db: Database): string {
  return setting(db, 'currency') || 'SAR';
}

function existingInvoice(
  db: Database,
  billId: string | number,
): { id: string; status: string } | undefined {
  return db
    .prepare(
      "SELECT id, status FROM zatca_fiscal_documents WHERE bill_id = ? AND document_type = 'simplified_invoice'",
    )
    .get(billId) as { id: string; status: string } | undefined;
}

/**
 * Records the simplified invoice for a bill that has just become fully paid.
 * Idempotent: a bill that already has its invoice returns the existing record.
 * `projectOrder` supplies the bill's order as the receipt shows it (items, add-ons,
 * split allocations); it is frozen into the record.
 */
export function recordPaidBillInvoice(
  db: Database,
  billId: string | number,
  projectOrder: (orderId: number, billId: number) => unknown,
): { id: string; counter: number; status: string } | null {
  const environment = activeZatcaEnvironment(db);
  if (!environment) return null;
  const existing = existingInvoice(db, billId);
  if (existing) {
    const row = db
      .prepare('SELECT counter FROM zatca_fiscal_documents WHERE id = ?')
      .get(existing.id) as { counter: number };
    return { id: existing.id, counter: row.counter, status: existing.status };
  }
  const bill = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId) as
    | Record<string, unknown>
    | undefined;
  if (!bill || bill.payment_status !== 'paid') {
    throw new FiscalConflictError(
      'Only a fully paid bill can be recorded as a tax invoice',
      'zatca_bill_not_paid',
    );
  }
  const order = projectOrder(Number(bill.order_id), Number(bill.id)) as
    | { id?: unknown; items?: unknown }
    | null
    | undefined;
  if (!order || Number(order.id) !== Number(bill.order_id) || !Array.isArray(order.items)) {
    throw new FiscalConflictError(
      'The bill could not be read for its tax invoice record',
      'zatca_bill_projection_unavailable',
    );
  }
  const currency = billCurrency(db);
  const factor = getCurrencyMinorUnitFactor(currency);
  // VAT-inclusive invoice total excludes the non-taxable cash round-off.
  const totalWithVat = toMinor(bill.total, factor) - toMinor(bill.round_off, factor);
  const vat = toMinor(bill.tax_amount, factor);
  const { credential, previousInvoiceHash } = prepareSigning(db, environment);
  const id = randomUUID();
  const counter = nextCounter(db, environment);
  const createdAt = now();
  const issuedAt = String(bill.paid_at || createdAt);
  const seller = sellerSnapshot(db);
  const snapshot = { seller, bill, order };
  const signed = signDocument(
    () =>
      invoiceInput({
        snapshot: snapshot as Parameters<typeof invoiceInput>[0]['snapshot'],
        documentId: id,
        counter,
        previousInvoiceHash,
        issuedAt,
        totalWithVatMinor: totalWithVat,
        vatMinor: vat,
      }),
    credential,
    seller.timezone,
  );
  db.prepare(
    `INSERT INTO zatca_fiscal_documents
      (id, document_type, bill_id, counter, environment, status, total_with_vat_minor, vat_minor,
       currency, issued_at, snapshot_json, signed_xml, invoice_hash, previous_invoice_hash,
       qr_payload, created_at, signed_at)
     VALUES (?, 'simplified_invoice', ?, ?, ?, 'signed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    bill.id,
    counter,
    environment,
    totalWithVat,
    vat,
    currency,
    issuedAt,
    JSON.stringify(snapshot),
    signed.xml,
    signed.invoiceHash,
    previousInvoiceHash,
    signed.qr,
    createdAt,
    createdAt,
  );
  enqueueReport(db, id, createdAt);
  return { id, counter, status: 'signed' };
}

/**
 * A live tax invoice is always corrected with a live credit note, even while issuance is
 * switched off: otherwise a refund would leave ZATCA holding a sale that was given back.
 */
function liveInvoiceEnvironment(db: Database, billId: string | number): ZatcaEnvironment | null {
  if (!editionFeatures(currentEdition()).zatca || !hasFiscalTables(db)) return null;
  const live = db
    .prepare(
      "SELECT 1 FROM zatca_fiscal_documents WHERE bill_id = ? AND document_type = 'simplified_invoice' AND environment = 'production'",
    )
    .get(billId);
  return live ? 'production' : null;
}

/**
 * Records the simplified credit note for a refund, linked to the bill's invoice.
 * A refund on a bill with no invoice record is refused while issuance is on, because
 * ZATCA credit notes must reference the original invoice.
 */
export function recordRefundCreditNote(
  db: Database,
  billId: string | number,
  refundId: string | number,
): { id: string; counter: number } | null {
  const environment = activeZatcaEnvironment(db) ?? liveInvoiceEnvironment(db, billId);
  if (!environment) return null;
  const existing = db
    .prepare('SELECT id, counter FROM zatca_fiscal_documents WHERE refund_id = ?')
    .get(refundId) as { id: string; counter: number } | undefined;
  if (existing) return existing;
  const original = db
    .prepare(
      "SELECT id, counter, environment, snapshot_json FROM zatca_fiscal_documents WHERE bill_id = ? AND document_type = 'simplified_invoice'",
    )
    .get(billId) as
    | { id: string; counter: number; environment: string; snapshot_json: string }
    | undefined;
  if (!original) {
    throw new FiscalConflictError(
      'This bill has no tax invoice record, so a credit note cannot be issued for it',
      'zatca_original_invoice_missing',
    );
  }
  if (original.environment !== environment) {
    // A live credit note must point at a live invoice. A bill sold while the till was in
    // the ZATCA simulation was never a real tax invoice from this till.
    throw new FiscalConflictError(
      'This bill was sold while ZATCA invoices were in simulation, so a live credit note cannot be issued for it. Refund it the way the shop refunded sales before going live.',
      'zatca_original_invoice_other_environment',
    );
  }
  const refund = db
    .prepare('SELECT * FROM refunds WHERE id = ? AND bill_id = ?')
    .get(refundId, billId) as Record<string, unknown> | undefined;
  if (!refund) {
    throw new FiscalConflictError('The refund is not linked to this bill', 'zatca_refund_mismatch');
  }
  const currency = billCurrency(db);
  const factor = getCurrencyMinorUnitFactor(currency);
  const amountMinor = Math.round((Number(refund.amount_cents) || 0) * (factor / 100));
  const originalSnapshot = JSON.parse(original.snapshot_json) as {
    bill?: Record<string, unknown>;
  };
  const vatMinor = creditNoteVatMinor(db, refund, originalSnapshot.bill ?? {}, amountMinor, factor);
  const { credential, previousInvoiceHash } = prepareSigning(db, environment);
  const id = randomUUID();
  const counter = nextCounter(db, environment);
  const createdAt = now();
  const issuedAt = String(refund.created_at || createdAt);
  const seller = sellerSnapshot(db);
  const itemName = refund.order_item_id
    ? (
        db
          .prepare('SELECT product_name FROM order_items WHERE id = ?')
          .get(refund.order_item_id) as { product_name?: string } | undefined
      )?.product_name
    : undefined;
  const signed = signDocument(
    () =>
      creditNoteInput({
        seller,
        documentId: id,
        counter,
        previousInvoiceHash,
        issuedAt,
        originalInvoiceNumber: String(originalSnapshot.bill?.bill_number ?? ''),
        refund,
        itemName,
        totalWithVatMinor: amountMinor,
        vatMinor,
      }),
    credential,
    seller.timezone,
  );
  db.prepare(
    `INSERT INTO zatca_fiscal_documents
      (id, document_type, bill_id, refund_id, original_document_id, counter, environment, status,
       total_with_vat_minor, vat_minor, currency, issued_at, snapshot_json, signed_xml,
       invoice_hash, previous_invoice_hash, qr_payload, created_at, signed_at)
     VALUES (?, 'simplified_credit_note', ?, ?, ?, ?, ?, 'signed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    billId,
    refundId,
    original.id,
    counter,
    environment,
    amountMinor,
    vatMinor,
    currency,
    issuedAt,
    JSON.stringify({
      seller,
      original: { document_id: original.id, counter: original.counter },
      refund,
    }),
    signed.xml,
    signed.invoiceHash,
    previousInvoiceHash,
    signed.qr,
    createdAt,
    createdAt,
  );
  enqueueReport(db, id, createdAt);
  return { id, counter };
}

/**
 * VAT carried by a refund: the refunded item's VAT share when one item is refunded,
 * otherwise the invoice's VAT share (same rule as the monthly VAT report).
 */
function creditNoteVatMinor(
  db: Database,
  refund: Record<string, unknown>,
  bill: Record<string, unknown>,
  amountMinor: number,
  factor: number,
): number {
  if (refund.order_item_id) {
    const item = db
      .prepare('SELECT total, tax_amount FROM order_items WHERE id = ?')
      .get(refund.order_item_id) as { total?: number; tax_amount?: number } | undefined;
    const itemTotal = toMinor(item?.total, factor);
    const itemVat = toMinor(item?.tax_amount, factor);
    if (item && itemTotal > 0) return Math.round((amountMinor * itemVat) / itemTotal);
  }
  const base = toMinor(bill.total, factor) - toMinor(bill.round_off, factor);
  const vat = toMinor(bill.tax_amount, factor);
  return base > 0 ? Math.round((amountMinor * vat) / base) : 0;
}

/**
 * Whether bill responses carry the read-only `fiscal` field: while issuance is on, or
 * once any fiscal document exists. Shops that never switched it on see no change.
 */
export function zatcaFiscalStatusVisible(db: Database): boolean {
  if (!hasFiscalTables(db)) return false;
  if ((setting(db, 'zatca_environment') || 'disabled') !== 'disabled') return true;
  return Boolean(db.prepare('SELECT 1 FROM zatca_fiscal_documents LIMIT 1').get());
}

/** True when the bill already has its tax invoice record. */
export function billHasFiscalInvoice(db: Database, billId: string | number): boolean {
  return hasFiscalTables(db) && Boolean(existingInvoice(db, billId));
}

/**
 * Refuses a change to a bill that has been recorded as a tax invoice. ZATCA does not
 * allow an issued invoice to change; the correction is a refund (credit note) and a
 * new bill.
 */
export function assertBillNotFiscallyIssued(db: Database, billId: string | number): void {
  if (billHasFiscalInvoice(db, billId)) {
    throw new FiscalConflictError(
      'This bill has been issued as a tax invoice and cannot change. Refund it and create a new bill instead.',
      'zatca_bill_issued',
    );
  }
}

/** Read-only fiscal status for bills, keyed by bill id. Unpaid bills get no entry. */
export function fiscalStatusesForBills(
  db: Database,
  bills: Array<{ id: unknown; payment_status?: unknown }>,
): Map<number, FiscalBillStatus> {
  const result = new Map<number, FiscalBillStatus>();
  if (bills.length === 0 || !hasFiscalTables(db)) return result;
  const ids = bills.map((bill) => Number(bill.id)).filter(Number.isFinite);
  for (let offset = 0; offset < ids.length; offset += 400) {
    const chunk = ids.slice(offset, offset + 400);
    const marks = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT d.bill_id, d.id, d.counter, d.environment, d.status, j.status AS reporting_status,
           (SELECT COUNT(*) FROM zatca_fiscal_documents c
             WHERE c.original_document_id = d.id) AS credit_notes
         FROM zatca_fiscal_documents d
         LEFT JOIN zatca_reporting_jobs j ON j.document_id = d.id
         WHERE d.document_type = 'simplified_invoice' AND d.bill_id IN (${marks})`,
      )
      .all(...chunk) as Array<{
      bill_id: number;
      id: string;
      counter: number;
      environment: string;
      status: FiscalIssuanceStatus;
      reporting_status: string | null;
      credit_notes: number;
    }>;
    for (const row of rows) {
      result.set(Number(row.bill_id), {
        documentId: row.id,
        counter: row.counter,
        environment: row.environment,
        issuanceStatus: row.status,
        reportingStatus: row.reporting_status,
        creditNotes: Number(row.credit_notes) || 0,
      });
    }
  }
  for (const bill of bills) {
    const id = Number(bill.id);
    if (result.has(id)) continue;
    const status = String(bill.payment_status ?? '');
    if (status === 'unpaid' || status === 'partial' || status === 'partially_paid') continue;
    result.set(id, {
      documentId: null,
      counter: null,
      environment: null,
      issuanceStatus: 'not_issued',
      reportingStatus: null,
      creditNotes: 0,
    });
  }
  return result;
}
