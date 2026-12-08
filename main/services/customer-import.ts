// FactorPOS: bulk customer import from a CSV file (Customers → Import).
//
// Rules match adding a customer by hand: a name is required, a phone must be a
// valid number for the store's country (or a full international number), and
// the address obeys the same length limit. An existing customer is never
// changed: a row whose phone is already on file (active or not) is skipped, and
// so is a second row with the same phone in the file.
import { randomUUID } from 'crypto';
import type { Database } from 'better-sqlite3';
import { now } from '../db';
import { parsePhoneE164, stripPhoneDigits } from '../lib/phone';
import { validateCustomerAddress } from '../routes/orders-validation';
import { parseCSV } from '../routes/menu-csv';

// A customer row is ~100 bytes, so this allows tens of thousands of customers
// while keeping one request bounded.
export const CUSTOMER_IMPORT_MAX_BYTES = 5_000_000;
export const CUSTOMER_IMPORT_MAX_ROWS = 50_000;
const MAX_NAME_LENGTH = 255;
const MAX_EMAIL_LENGTH = 255;
const MAX_NOTES_LENGTH = 2_000;
// The preview lists every problem row up to this many; counts are always exact.
const MAX_LISTED_ISSUES = 500;
const NEW_SAMPLE_SIZE = 20;

type Field = 'name' | 'phone' | 'email' | 'address' | 'notes';

const HEADER_ALIASES: Record<string, Field> = {
  name: 'name',
  'customer name': 'name',
  customer: 'name',
  'full name': 'name',
  الاسم: 'name',
  'اسم العميل': 'name',
  phone: 'phone',
  'phone number': 'phone',
  mobile: 'phone',
  'mobile number': 'phone',
  telephone: 'phone',
  whatsapp: 'phone',
  الجوال: 'phone',
  'رقم الجوال': 'phone',
  الهاتف: 'phone',
  'رقم الهاتف': 'phone',
  email: 'email',
  'e-mail': 'email',
  'email address': 'email',
  'البريد الإلكتروني': 'email',
  address: 'address',
  'delivery address': 'address',
  العنوان: 'address',
  notes: 'notes',
  note: 'notes',
  ملاحظات: 'notes',
};

export type CustomerImportStatus = 'new' | 'exists' | 'duplicate_in_file' | 'invalid';

export interface CustomerImportIssue {
  /** Spreadsheet row number (the header is row 1). */
  row: number;
  name: string;
  phone: string;
  status: Exclude<CustomerImportStatus, 'new'>;
  /** Stable reason the screen translates; message is the English detail. */
  code: CustomerImportIssueCode;
  message: string;
}

export type CustomerImportIssueCode =
  | 'exists'
  | 'duplicate'
  | 'name_required'
  | 'phone_invalid'
  | 'too_long';

export interface CustomerImportResult {
  dry_run: boolean;
  total: number;
  /** Rows that are (or, in a preview, would be) added. */
  created: number;
  skipped_existing: number;
  skipped_duplicate: number;
  invalid: number;
  issues: CustomerImportIssue[];
  issues_truncated: boolean;
  /** The first few customers to be added, for the preview. */
  sample: Array<{ row: number; name: string; phone: string | null }>;
}

export class CustomerImportError extends Error {
  readonly statusCode = 400;
}

function normalizeHeader(header: string): string {
  return header
    .replace(/^﻿/, '')
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, ' ');
}

function mapHeaders(headerRow: string[]): Array<Field | null> {
  const mapped = headerRow.map((header) => HEADER_ALIASES[normalizeHeader(header)] ?? null);
  if (!mapped.includes('name')) {
    throw new CustomerImportError('The file needs a "name" column.');
  }
  return mapped;
}

/**
 * Spreadsheets often drop the "+" from international numbers (966501234567)
 * or use a "00" prefix. Try the cell as typed first, then as a full number.
 */
export function parseImportPhone(
  raw: string,
  country: string,
): { e164: string; countryCode: string } | null {
  const direct = parsePhoneE164(raw, country);
  if (direct) return direct;
  const compact = raw.replace(/[\s\-().]/g, '');
  const digits = compact.startsWith('00') ? compact.slice(2) : compact;
  if (/^\d{8,15}$/.test(digits)) return parsePhoneE164(`+${digits}`, country);
  return null;
}

interface PlannedRow {
  row: number;
  name: string;
  phone: string | null;
  countryCode: string | null;
  email: string | null;
  address: string | null;
  notes: string | null;
}

/**
 * Checks every row and, unless dryRun, adds the new customers in one
 * transaction. Duplicates are checked inside that transaction, so a customer
 * added on another till between preview and import is still skipped.
 */
export function importCustomersCsv(
  db: Database,
  csv: string,
  options: { country: string; dryRun: boolean },
): CustomerImportResult {
  if (typeof csv !== 'string' || !csv.trim()) {
    throw new CustomerImportError('No CSV data provided');
  }
  let parsed: string[][];
  try {
    parsed = parseCSV(csv, {
      maxBytes: CUSTOMER_IMPORT_MAX_BYTES,
      maxRows: CUSTOMER_IMPORT_MAX_ROWS,
    });
  } catch (error) {
    throw new CustomerImportError(error instanceof Error ? error.message : 'Invalid CSV');
  }
  if (parsed.length < 2) throw new CustomerImportError('The file has no customer rows.');
  const fields = mapHeaders(parsed[0]);

  const run = (): CustomerImportResult => {
    const result: CustomerImportResult = {
      dry_run: options.dryRun,
      total: parsed.length - 1,
      created: 0,
      skipped_existing: 0,
      skipped_duplicate: 0,
      invalid: 0,
      issues: [],
      issues_truncated: false,
      sample: [],
    };
    const addIssue = (issue: CustomerImportIssue) => {
      if (issue.status === 'exists') result.skipped_existing++;
      else if (issue.status === 'duplicate_in_file') result.skipped_duplicate++;
      else result.invalid++;
      if (result.issues.length < MAX_LISTED_ISSUES) result.issues.push(issue);
      else result.issues_truncated = true;
    };

    const findByPhone = db.prepare('SELECT id FROM customers WHERE phone_digits IN (?, ?) LIMIT 1');
    const findNamedWithoutPhone = db.prepare(
      "SELECT id FROM customers WHERE is_active = 1 AND (phone IS NULL OR phone = '') AND name = ? COLLATE NOCASE LIMIT 1",
    );
    const insert = db.prepare(`
      INSERT INTO customers (id, phone, name, email, country_code, address, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const seenPhones = new Set<string>();
    const seenNamesWithoutPhone = new Set<string>();
    const timestamp = now();

    parsed.slice(1).forEach((cells, index) => {
      const rowNumber = index + 2;
      const value = (field: Field) => {
        const at = fields.indexOf(field);
        return at >= 0 ? String(cells[at] ?? '').trim() : '';
      };
      const name = value('name');
      const rawPhone = value('phone');
      const email = value('email');
      const address = value('address');
      const notes = value('notes');
      const invalid = (code: CustomerImportIssueCode, message: string) =>
        addIssue({
          row: rowNumber,
          name,
          phone: rawPhone,
          status: 'invalid',
          code,
          message,
        });

      if (!name) return invalid('name_required', 'Name is required');
      if (name.length > MAX_NAME_LENGTH) return invalid('too_long', 'Name is too long');
      if (email.length > MAX_EMAIL_LENGTH) return invalid('too_long', 'Email is too long');
      if (notes.length > MAX_NOTES_LENGTH) return invalid('too_long', 'Notes are too long');
      try {
        validateCustomerAddress(db, address || null);
      } catch (error) {
        return invalid('too_long', error instanceof Error ? error.message : 'Address is too long');
      }

      let phone: { e164: string; countryCode: string } | null = null;
      if (rawPhone) {
        phone = parseImportPhone(rawPhone, options.country);
        if (!phone) return invalid('phone_invalid', 'Phone number is not valid');
        const digits = stripPhoneDigits(phone.e164);
        if (seenPhones.has(digits)) {
          return addIssue({
            row: rowNumber,
            name,
            phone: rawPhone,
            status: 'duplicate_in_file',
            code: 'duplicate',
            message: 'Same phone as an earlier row',
          });
        }
        seenPhones.add(digits);
        const legacyDigits = stripPhoneDigits(rawPhone);
        if (findByPhone.get(digits, legacyDigits || digits)) {
          return addIssue({
            row: rowNumber,
            name,
            phone: rawPhone,
            status: 'exists',
            code: 'exists',
            message: 'A customer with this phone already exists',
          });
        }
      } else {
        // Without a phone the name is the only key, so re-importing the same
        // file does not add the same customer twice.
        const key = name.toLowerCase();
        if (seenNamesWithoutPhone.has(key)) {
          return addIssue({
            row: rowNumber,
            name,
            phone: '',
            status: 'duplicate_in_file',
            code: 'duplicate',
            message: 'Same name (no phone) as an earlier row',
          });
        }
        seenNamesWithoutPhone.add(key);
        if (findNamedWithoutPhone.get(name)) {
          return addIssue({
            row: rowNumber,
            name,
            phone: '',
            status: 'exists',
            code: 'exists',
            message: 'A customer with this name and no phone already exists',
          });
        }
      }

      const planned: PlannedRow = {
        row: rowNumber,
        name,
        phone: phone?.e164 ?? null,
        countryCode: phone?.countryCode ?? null,
        email: email || null,
        address: address || null,
        notes: notes || null,
      };
      result.created++;
      if (result.sample.length < NEW_SAMPLE_SIZE) {
        result.sample.push({
          row: planned.row,
          name: planned.name,
          phone: planned.phone,
        });
      }
      if (!options.dryRun) {
        insert.run(
          `cust-${randomUUID()}`,
          planned.phone,
          planned.name,
          planned.email,
          planned.countryCode,
          planned.address,
          planned.notes,
          timestamp,
          timestamp,
        );
      }
    });
    return result;
  };

  return options.dryRun ? run() : db.transaction(run)();
}
