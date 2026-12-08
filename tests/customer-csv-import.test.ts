/**
 * FactorPOS: Customers → Import (CSV). A preview saves nothing; the import adds
 * only new customers and never changes an existing one.
 */

const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => '/tmp', getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments);
};

const { buildIdealSchemaDb } = require('../main/db');
const {
  importCustomersCsv,
  parseImportPhone,
  CustomerImportError,
} = require('../main/services/customer-import');
const { assertEqualOrThrow, assertOrThrow } = require('./helpers/test-setup');

const db = buildIdealSchemaDb();
const SA = { country: 'SA' };
const count = () => db.prepare('SELECT COUNT(*) AS n FROM customers').get().n;
const byPhone = (phone) => db.prepare('SELECT * FROM customers WHERE phone = ?').get(phone);

db.prepare(
  "INSERT INTO customers (id, name, phone, address, is_active) VALUES ('c-old', 'Old Name', '+966501110000', 'Old address', 1)",
).run();
db.prepare(
  "INSERT INTO customers (id, name, phone, is_active) VALUES ('c-gone', 'Gone', '+966501110001', 0)",
).run();

const csv = [
  'Name,Phone,Email,Address,Notes',
  'Ahmed,0501234567,ahmed@example.com,"Al Khaldiyah, Hofuf",VIP',
  'Sara,966501234568,,,',
  'Sara again,+966 50 123 4568,,,',
  'Old Name changed,0501110000,,New address,',
  'Inactive one,0501110001,,,',
  'Bad phone,12345,,,',
  ',0501234569,,,',
  'Walk-in Khalid,,,,',
  'walk-in khalid,,,,',
].join('\r\n');

try {
  // Phone cells as spreadsheets save them.
  assertEqualOrThrow(
    parseImportPhone('0501234567', 'SA')?.e164,
    '+966501234567',
    'local SA number',
  );
  assertEqualOrThrow(
    parseImportPhone('966501234567', 'SA')?.e164,
    '+966501234567',
    'number without +',
  );
  assertEqualOrThrow(parseImportPhone('00966501234567', 'SA')?.e164, '+966501234567', '00 prefix');
  assertEqualOrThrow(parseImportPhone('12345', 'SA'), null, 'too short is invalid');

  // Preview: counts and issues, nothing saved.
  const before = count();
  const preview = importCustomersCsv(db, csv, { ...SA, dryRun: true });
  assertEqualOrThrow(preview.dry_run, true, 'preview is a dry run');
  assertEqualOrThrow(preview.total, 9, 'all data rows counted');
  assertEqualOrThrow(preview.created, 3, 'Ahmed, Sara, Walk-in Khalid would be added');
  assertEqualOrThrow(preview.skipped_existing, 2, 'active and inactive existing phones skipped');
  assertEqualOrThrow(
    preview.skipped_duplicate,
    2,
    'repeated phone and repeated no-phone name skipped',
  );
  assertEqualOrThrow(preview.invalid, 2, 'bad phone and missing name are invalid');
  assertEqualOrThrow(count(), before, 'preview saves nothing');
  const issueAt = (row) => preview.issues.find((issue) => issue.row === row);
  assertEqualOrThrow(issueAt(4).status, 'duplicate_in_file', 'row 4 repeats row 3 phone');
  assertEqualOrThrow(issueAt(5).status, 'exists', 'row 5 phone already on file');
  assertEqualOrThrow(issueAt(7).code, 'phone_invalid', 'row 7 bad phone');
  assertEqualOrThrow(issueAt(8).code, 'name_required', 'row 8 has no name');
  assertEqualOrThrow(preview.sample[0].phone, '+966501234567', 'sample shows the saved phone');

  // Import: adds only the new rows, existing customers untouched.
  const done = importCustomersCsv(db, csv, { ...SA, dryRun: false });
  assertEqualOrThrow(done.created, 3, 'three customers added');
  assertEqualOrThrow(count(), before + 3, 'row count grew by three');
  const ahmed = byPhone('+966501234567');
  assertEqualOrThrow(ahmed.name, 'Ahmed', 'name saved');
  assertEqualOrThrow(ahmed.address, 'Al Khaldiyah, Hofuf', 'quoted address with comma saved');
  assertEqualOrThrow(ahmed.email, 'ahmed@example.com', 'email saved');
  assertEqualOrThrow(ahmed.notes, 'VIP', 'notes saved');
  assertEqualOrThrow(ahmed.country_code, '+966', 'country code saved');
  assertOrThrow(String(ahmed.id).startsWith('cust-'), 'id uses the usual prefix');
  const old = byPhone('+966501110000');
  assertEqualOrThrow(old.name, 'Old Name', 'existing name not overwritten');
  assertEqualOrThrow(old.address, 'Old address', 'existing address not overwritten');
  assertEqualOrThrow(byPhone('+966501110001').is_active, 0, 'inactive customer not reactivated');

  // Re-importing the same file adds nothing.
  const again = importCustomersCsv(db, csv, { ...SA, dryRun: false });
  assertEqualOrThrow(again.created, 0, 're-import adds nothing');
  assertEqualOrThrow(count(), before + 3, 'still three added');

  // Arabic headers and a UTF-8 BOM from Excel.
  const arabic = '﻿الاسم,رقم الجوال,العنوان\nفاطمة,0551234567,الهفوف';
  const ar = importCustomersCsv(db, arabic, { ...SA, dryRun: false });
  assertEqualOrThrow(ar.created, 1, 'Arabic headers understood');
  assertEqualOrThrow(byPhone('+966551234567').address, 'الهفوف', 'Arabic address saved');

  // A file without a name column is refused as a whole.
  let refused = false;
  try {
    importCustomersCsv(db, 'phone\n0501234570', { ...SA, dryRun: true });
  } catch (error) {
    refused = error instanceof CustomerImportError && /name/.test(error.message);
  }
  assertOrThrow(refused, 'missing name column is refused');

  // An over-long address is refused for that row only.
  db.prepare(
    "INSERT OR REPLACE INTO settings (key, value) VALUES ('max_customer_address_length', '10')",
  ).run();
  const long = importCustomersCsv(db, 'name,phone,address\nLong,0501234571,A very long address', {
    ...SA,
    dryRun: true,
  });
  assertEqualOrThrow(long.invalid, 1, 'over-long address is invalid');

  db.close();
  console.log('\nAll assertions passed');
  process.exit(0);
} catch (err) {
  try {
    db.close();
  } catch {}
  console.error('FAILED:', err.message);
  process.exit(1);
}
