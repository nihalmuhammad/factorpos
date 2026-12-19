/**
 * FactorPOS migration track: fresh installs, the legacy v85 repair, and the
 * guarantee that FactorPOS never claims an upstream FloCafe schema number.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');

let activeTestDir = '';
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => activeTestDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initDatabase,
  getDatabase,
  getCurrentSchemaVersion,
  MIGRATIONS,
  FACTORPOS_MIGRATIONS,
  closeDatabase,
  buildIdealSchemaDb,
  SchemaVersionMismatchError,
  getTables,
} = require('../main/db');

const TOKEN_MIGRATION_ID = '2026-09-28-add-daily-close-token-number';
const UPSTREAM_TARGET = MIGRATIONS[MIGRATIONS.length - 1].version;

let passed = 0;
function assert(condition: boolean, message: string) {
  if (!condition) throw new Error(message);
  passed++;
  console.log(`  ✓ ${message}`);
}

function freshDir(label: string) {
  if (activeTestDir) fs.rmSync(activeTestDir, { recursive: true, force: true });
  activeTestDir = fs.mkdtempSync(path.join(os.tmpdir(), `factorpos-migrations-${label}-`));
}

function hasTokenColumn(db: any): boolean {
  return (db.prepare('PRAGMA table_info(orders)').all() as Array<{ name: string }>).some(
    (column) => column.name === 'token_number',
  );
}

function appliedIds(db: any): string[] {
  return (
    db.prepare('SELECT id FROM _factorpos_migrations ORDER BY id').all() as Array<{ id: string }>
  ).map((row) => row.id);
}

function backups(pattern: RegExp): string[] {
  const dir = path.join(activeTestDir, 'backups');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name: string) => pattern.test(name)) : [];
}

const ALL_MIGRATIONS = MIGRATIONS.slice();

/** Opens a database built only from FloCafe 3.9.0's migrations (v84), like an old FactorPOS shop PC. */
function initLegacyBaseDatabase() {
  MIGRATIONS.splice(
    0,
    MIGRATIONS.length,
    ...ALL_MIGRATIONS.filter((migration: any) => migration.version <= 84),
  );
  try {
    initDatabase();
  } finally {
    MIGRATIONS.splice(0, MIGRATIONS.length, ...ALL_MIGRATIONS);
  }
}

/** Rewinds the current database to the state an older FactorPOS build left it in. */
function rewindToLegacy(version: number, keepToken: boolean) {
  const db = getDatabase();
  if (!keepToken) {
    db.exec('DROP INDEX IF EXISTS idx_orders_token_number');
    db.exec('ALTER TABLE orders DROP COLUMN token_number');
  }
  db.exec('DROP TABLE _factorpos_migrations');
  db.pragma(`user_version = ${version}`);
  closeDatabase();
}

function main() {
  assert(
    MIGRATIONS.every((migration: any) => migration.name !== 'add_daily_close_token_number'),
    'no FactorPOS migration uses an upstream schema number',
  );

  freshDir('fresh');
  initDatabase();
  let db = getDatabase();
  assert(
    getCurrentSchemaVersion() === UPSTREAM_TARGET,
    'fresh install stays on upstream numbering',
  );
  assert(hasTokenColumn(db), 'fresh install includes orders.token_number');
  assert(
    appliedIds(db).length === FACTORPOS_MIGRATIONS.length,
    'fresh install records every FactorPOS migration',
  );
  closeDatabase();

  const ideal = buildIdealSchemaDb();
  assert(hasTokenColumn(ideal), 'ideal schema reference includes FactorPOS columns');
  ideal.close();

  // Shop databases from FactorPOS 3.9.0–3.9.1-beta.1 sit at user_version 85.
  freshDir('legacy-v85');
  initLegacyBaseDatabase();
  getDatabase()
    .prepare(
      `INSERT INTO orders (order_number, type, status, token_number) VALUES ('ORD-LEGACY-85', 'takeaway', 'completed', 7)`,
    )
    .run();
  rewindToLegacy(85, true);
  initDatabase();
  db = getDatabase();
  assert(
    getCurrentSchemaVersion() === UPSTREAM_TARGET,
    'legacy v85 database rejoins upstream numbering and runs FloCafe v85+',
  );
  assert(
    getTables(db).includes('inventory_movements'),
    "FloCafe's own v85 (inventory_movements) ran after the repair",
  );
  assert(
    appliedIds(db).includes(TOKEN_MIGRATION_ID),
    'legacy token migration is recorded as applied',
  );
  const legacy = db
    .prepare(`SELECT token_number FROM orders WHERE order_number = 'ORD-LEGACY-85'`)
    .get() as any;
  assert(legacy?.token_number === 7, 'repair keeps existing orders and their tokens');
  assert(backups(/pre-v85-to-v84\.db$/).length === 1, 'repair takes a backup first');
  const backupCount = backups(/\.db$/).length;
  closeDatabase();
  initDatabase();
  assert(
    getCurrentSchemaVersion() === UPSTREAM_TARGET && backups(/\.db$/).length === backupCount,
    'restart after repair is a no-op',
  );
  closeDatabase();

  // A v84 database from before the token feature gets the column through the FactorPOS track.
  freshDir('v84');
  initLegacyBaseDatabase();
  getDatabase()
    .prepare(
      `INSERT INTO orders (order_number, type, status) VALUES ('ORD-LEGACY-84', 'takeaway', 'completed')`,
    )
    .run();
  rewindToLegacy(84, false);
  initDatabase();
  db = getDatabase();
  assert(hasTokenColumn(db), 'v84 upgrade adds orders.token_number');
  assert(getCurrentSchemaVersion() === UPSTREAM_TARGET, 'v84 upgrade keeps upstream numbering');
  const old = db
    .prepare(`SELECT token_number FROM orders WHERE order_number = 'ORD-LEGACY-84'`)
    .get() as any;
  assert(old && old.token_number === null, 'v84 upgrade preserves existing orders');
  assert(backups(/pre-v84-to-v125\.db$/).length === 1, 'upgrade takes a backup first');
  closeDatabase();

  // A database that really ran FloCafe's v85 (inventory_movements exists) must not be rewound.
  freshDir('upstream-v85');
  MIGRATIONS.splice(
    0,
    MIGRATIONS.length,
    ...ALL_MIGRATIONS.filter((migration: any) => migration.version <= 85),
  );
  try {
    initDatabase();
  } finally {
    MIGRATIONS.splice(0, MIGRATIONS.length, ...ALL_MIGRATIONS);
  }
  assert(
    getCurrentSchemaVersion() === 85 && getTables(getDatabase()).includes('inventory_movements'),
    'fixture ran FloCafe v85',
  );
  closeDatabase();
  initDatabase();
  assert(
    backups(/pre-v85-to-v84\.db$/).length === 0,
    'an upstream-owned v85 database is not rewound',
  );
  assert(
    getCurrentSchemaVersion() === UPSTREAM_TARGET,
    'an upstream-owned v85 database upgrades normally',
  );
  closeDatabase();

  // Shops kept FloCafe's 'classic' default while the browser always printed the compact
  // ORDER NOTE; the setting is now honoured, so 'classic' moves to 'compact' once.
  const COMPACT = JSON.stringify({ source: 'core', id: 'compact' });
  const billTemplate = () =>
    (getDatabase().prepare(`SELECT value FROM settings WHERE key = 'bill_template'`).get() as any)
      ?.value;
  freshDir('bill-template-fresh');
  initDatabase();
  assert(
    billTemplate() === JSON.stringify({ source: 'core', id: 'classic' }),
    "a fresh install keeps FloCafe's default; the owner picks a format",
  );
  closeDatabase();
  for (const [label, before, after] of [
    ['core-classic', JSON.stringify({ source: 'core', id: 'classic' }), COMPACT],
    ['legacy-classic', 'classic', COMPACT],
    [
      'saudi',
      JSON.stringify({ source: 'core', id: 'saudi' }),
      JSON.stringify({ source: 'core', id: 'saudi' }),
    ],
    [
      'pack',
      JSON.stringify({ source: 'pack', id: 'sa.vat.tax-invoice.v1' }),
      JSON.stringify({ source: 'pack', id: 'sa.vat.tax-invoice.v1' }),
    ],
  ]) {
    freshDir(`bill-template-${label}`);
    initDatabase();
    getDatabase().prepare(`UPDATE settings SET value = ? WHERE key = 'bill_template'`).run(before);
    // An upgraded shop has orders; that is what marks it as an existing shop.
    getDatabase()
      .prepare(
        `INSERT INTO orders (order_number, type, status, token_number) VALUES (?, 'takeaway', 'completed', 1)`,
      )
      .run(`ORD-${label}`);
    getDatabase()
      .prepare(
        `DELETE FROM _factorpos_migrations WHERE id = '2026-11-24-bill-template-compact-default'`,
      )
      .run();
    closeDatabase();
    initDatabase();
    assert(billTemplate() === after, `bill_template ${label}: ${before} → ${after}`);
    getDatabase()
      .prepare(`UPDATE settings SET value = ? WHERE key = 'bill_template'`)
      .run(JSON.stringify({ source: 'core', id: 'classic' }));
    closeDatabase();
    initDatabase();
    assert(
      billTemplate() === JSON.stringify({ source: 'core', id: 'classic' }),
      `bill_template ${label}: a later choice of classic is kept`,
    );
    closeDatabase();
  }

  // ZATCA: a database from the simulation-only builds (one shared counter) gets one invoice
  // chain per environment, keeping every simulation document, its reporting job and the
  // freeze rules.
  {
    freshDir('zatca-chain');
    initDatabase();
    let db = getDatabase();
    db.pragma('foreign_keys = OFF');
    db.exec(`
      DROP TABLE zatca_reporting_jobs;
      DROP TABLE zatca_fiscal_documents;
      DROP TABLE zatca_fiscal_sequence;
      CREATE TABLE zatca_fiscal_sequence (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_counter INTEGER NOT NULL DEFAULT 0 CHECK (last_counter >= 0)
      );
      INSERT INTO zatca_fiscal_sequence (id, last_counter) VALUES (1, 2);
      CREATE TABLE zatca_fiscal_documents (
        id TEXT PRIMARY KEY,
        document_type TEXT NOT NULL
          CHECK (document_type IN ('simplified_invoice', 'simplified_credit_note')),
        bill_id INTEGER NOT NULL REFERENCES bills(id),
        refund_id INTEGER UNIQUE REFERENCES refunds(id),
        original_document_id TEXT REFERENCES zatca_fiscal_documents(id),
        counter INTEGER NOT NULL UNIQUE CHECK (counter > 0),
        environment TEXT NOT NULL CHECK (environment IN ('simulation', 'production')),
        status TEXT NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'signed', 'review')),
        total_with_vat_minor INTEGER NOT NULL,
        vat_minor INTEGER NOT NULL,
        currency TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        signed_xml TEXT,
        invoice_hash TEXT,
        previous_invoice_hash TEXT,
        qr_payload TEXT,
        created_at TEXT NOT NULL,
        signed_at TEXT,
        CHECK ((document_type = 'simplified_invoice' AND refund_id IS NULL AND original_document_id IS NULL)
          OR (document_type = 'simplified_credit_note' AND refund_id IS NOT NULL AND original_document_id IS NOT NULL))
      );
      CREATE TRIGGER zatca_fiscal_sequence_forward_only BEFORE UPDATE ON zatca_fiscal_sequence
        WHEN NEW.last_counter < OLD.last_counter
        BEGIN SELECT RAISE(ABORT, 'ZATCA invoice counter cannot go backwards'); END;
      CREATE TABLE zatca_reporting_jobs (
        document_id TEXT PRIMARY KEY REFERENCES zatca_fiscal_documents(id),
        status TEXT NOT NULL CHECK (status IN ('pending', 'reported', 'warning', 'rejected', 'review')),
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT,
        response_json TEXT,
        reviewed_at TEXT,
        reviewed_by TEXT,
        updated_at TEXT NOT NULL
      );
      INSERT INTO zatca_fiscal_documents (id, document_type, bill_id, counter, environment, status,
        total_with_vat_minor, vat_minor, currency, issued_at, snapshot_json, signed_xml, invoice_hash,
        previous_invoice_hash, qr_payload, created_at, signed_at)
      VALUES
        ('sim-1', 'simplified_invoice', 101, 1, 'simulation', 'signed', 1150, 150, 'SAR',
         '2026-12-01 10:00:00', '{}', '<Invoice/>', 'hash-1', 'base-pih', 'qr-1',
         '2026-12-01 10:00:00', '2026-12-01 10:00:00'),
        ('sim-2', 'simplified_invoice', 102, 2, 'simulation', 'signed', 2300, 300, 'SAR',
         '2026-12-01 11:00:00', '{}', '<Invoice/>', 'hash-2', 'hash-1', 'qr-2',
         '2026-12-01 11:00:00', '2026-12-01 11:00:00');
      INSERT INTO zatca_reporting_jobs (document_id, status, updated_at) VALUES
        ('sim-1', 'reported', '2026-12-01 10:01:00'), ('sim-2', 'pending', '2026-12-01 11:00:00');
      DELETE FROM _factorpos_migrations WHERE id = '2026-12-02-zatca-chain-per-environment';
    `);
    closeDatabase();
    const backupsBefore = backups(/\.db$/).length;

    initDatabase();
    db = getDatabase();
    assert(
      appliedIds(db).includes('2026-12-02-zatca-chain-per-environment'),
      'ZATCA chain migration applied to a simulation-era database',
    );
    assert(
      backups(/\.db$/).length === backupsBefore + 1,
      'a backup was taken before the ZATCA chain migration',
    );
    const docs = db
      .prepare(
        'SELECT id, counter, environment, invoice_hash, previous_invoice_hash FROM zatca_fiscal_documents ORDER BY counter',
      )
      .all() as any[];
    assert(
      JSON.stringify(docs) ===
        JSON.stringify([
          {
            id: 'sim-1',
            counter: 1,
            environment: 'simulation',
            invoice_hash: 'hash-1',
            previous_invoice_hash: 'base-pih',
          },
          {
            id: 'sim-2',
            counter: 2,
            environment: 'simulation',
            invoice_hash: 'hash-2',
            previous_invoice_hash: 'hash-1',
          },
        ]),
      'both simulation documents kept unchanged',
    );
    const sequence = db
      .prepare('SELECT environment, last_counter FROM zatca_fiscal_sequence ORDER BY environment')
      .all() as any[];
    assert(
      JSON.stringify(sequence) ===
        JSON.stringify([
          { environment: 'production', last_counter: 0 },
          { environment: 'simulation', last_counter: 2 },
        ]),
      'simulation keeps its counter (2); production starts at 0',
    );
    const jobs = db
      .prepare(
        'SELECT j.document_id, j.status FROM zatca_reporting_jobs j JOIN zatca_fiscal_documents d ON d.id = j.document_id ORDER BY d.counter',
      )
      .all() as any[];
    assert(
      jobs.length === 2 && jobs[1].status === 'pending',
      'reporting jobs still point at their documents (the pending one still waits)',
    );
    const refused = (sql: string) => {
      try {
        db.exec(sql);
        return false;
      } catch {
        return true;
      }
    };
    assert(
      refused("DELETE FROM zatca_fiscal_documents WHERE id = 'sim-1'"),
      'documents still cannot be deleted',
    );
    assert(
      refused("UPDATE zatca_fiscal_documents SET total_with_vat_minor = 1 WHERE id = 'sim-1'"),
      'documents are still frozen',
    );
    assert(
      refused("UPDATE zatca_fiscal_sequence SET last_counter = 1 WHERE environment = 'simulation'"),
      'the counter still cannot go backwards',
    );
    const insertDoc = (id: string, counter: number, environment: string) =>
      db
        .prepare(
          `INSERT INTO zatca_fiscal_documents (id, document_type, bill_id, counter, environment, status,
             total_with_vat_minor, vat_minor, currency, issued_at, snapshot_json, created_at)
           VALUES (?, 'simplified_invoice', ?, ?, ?, 'signed', 100, 13, 'SAR', 'now', '{}', 'now')`,
        )
        .run(id, 200 + counter, counter, environment);
    db.pragma('foreign_keys = OFF');
    insertDoc('live-1', 1, 'production');
    assert(true, 'a live document can take counter 1 while simulation has counter 1');
    let duplicate = false;
    try {
      insertDoc('sim-dup', 2, 'simulation');
    } catch {
      duplicate = true;
    }
    assert(duplicate, 'a counter is still unique within its environment');
    const fkProblems = db.prepare('PRAGMA foreign_key_check(zatca_reporting_jobs)').all();
    assert(fkProblems.length === 0, 'reporting jobs pass the foreign key check');
    closeDatabase();

    initDatabase();
    assert(
      (getDatabase().prepare('SELECT COUNT(*) AS n FROM zatca_fiscal_documents').get() as any).n ===
        3,
      'opening again does not run the chain migration twice',
    );
    closeDatabase();
  }

  // Held orders from before "hold any order": table-only, dine-in, one per table by convention.
  {
    const HELD_MIGRATION_ID = '2026-12-08-held-orders-any-order';
    freshDir('held-orders');
    initDatabase();
    let heldDb = getDatabase();
    heldDb.exec(`
      DROP TABLE held_orders;
      CREATE TABLE held_orders (
        id TEXT PRIMARY KEY,
        table_id TEXT NOT NULL,
        items TEXT NOT NULL,
        customer_id TEXT,
        guest_count INTEGER DEFAULT 1,
        order_notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        waived_charge_ids TEXT NOT NULL DEFAULT '[]',
        opted_in_charge_ids TEXT NOT NULL DEFAULT '[]'
      );
      INSERT INTO held_orders (id, table_id, items, customer_id, guest_count, order_notes,
                               created_at, updated_at, waived_charge_ids)
      VALUES
        ('ho-legacy-a', 'tbl-4', '[{"id":"a"}]', 'cust-1', 3, 'window seat',
         '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z', '["service"]'),
        ('ho-legacy-old', 'tbl-7', '[{"id":"old"}]', NULL, 1, '',
         '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.000Z', '[]'),
        ('ho-legacy-new', 'tbl-7', '[{"id":"new"}]', NULL, 2, '',
         '2026-12-01T11:00:00.000Z', '2026-12-01T11:00:00.000Z', '[]');
    `);
    heldDb.prepare('DELETE FROM _factorpos_migrations WHERE id = ?').run(HELD_MIGRATION_ID);
    closeDatabase();
    const heldBackupsBefore = backups(/\.db$/).length;

    initDatabase();
    heldDb = getDatabase();
    assert(
      backups(/\.db$/).length === heldBackupsBefore + 1,
      'held-orders migration takes a backup first',
    );
    assert(appliedIds(heldDb).includes(HELD_MIGRATION_ID), 'held-orders migration is recorded');
    const heldColumns = heldDb.prepare('PRAGMA table_info(held_orders)').all() as any[];
    const heldColumn = (name: string) => heldColumns.find((column) => column.name === name);
    assert(heldColumn('table_id')?.notnull === 0, 'held_orders.table_id is now optional');
    for (const name of [
      'order_type',
      'express',
      'label',
      'hold_number',
      'delivery_address',
      'delivery_note',
      'expected_payment_method',
      'expected_payment_method_id',
      'online_platform',
      'external_order_id',
      'customer_id',
      'waived_charge_ids',
      'opted_in_charge_ids',
    ]) {
      assert(Boolean(heldColumn(name)), `held_orders.${name} exists after the upgrade`);
    }
    const heldRows = heldDb.prepare('SELECT * FROM held_orders ORDER BY id').all() as any[];
    assert(heldRows.length === 3, 'every old hold survives the rebuild');
    assert(
      heldRows.every((row) => row.order_type === 'dine_in' && row.express === 0),
      'old holds default to dine_in, not Express',
    );
    const legacyA = heldRows.find((row) => row.id === 'ho-legacy-a');
    assert(
      legacyA.table_id === 'tbl-4' &&
        legacyA.items === '[{"id":"a"}]' &&
        legacyA.customer_id === 'cust-1' &&
        legacyA.guest_count === 3 &&
        legacyA.order_notes === 'window seat' &&
        legacyA.waived_charge_ids === '["service"]' &&
        legacyA.created_at === '2026-12-01T10:00:00.000Z',
      'an old hold keeps its table, items, customer, guests, notes, charges and time',
    );
    assert(
      heldRows.find((row) => row.id === 'ho-legacy-new').table_id === 'tbl-7' &&
        heldRows.find((row) => row.id === 'ho-legacy-old').table_id === null,
      'a duplicate table hold keeps the newest on the table and the older as a hold without a table',
    );
    heldDb.prepare("INSERT INTO held_orders (id, items) VALUES ('ho-no-table-1', '[]')").run();
    heldDb.prepare("INSERT INTO held_orders (id, items) VALUES ('ho-no-table-2', '[]')").run();
    assert(true, 'several holds without a table can coexist');
    let secondOnTable = false;
    try {
      heldDb
        .prepare("INSERT INTO held_orders (id, table_id, items) VALUES ('ho-dup', 'tbl-4', '[]')")
        .run();
    } catch {
      secondOnTable = true;
    }
    assert(secondOnTable, 'a table still takes only one hold');
    const heldBackupsAfter = backups(/\.db$/).length;
    closeDatabase();
    initDatabase();
    assert(
      (getDatabase().prepare('SELECT COUNT(*) AS n FROM held_orders').get() as any).n === 5 &&
        backups(/\.db$/).length === heldBackupsAfter,
      'opening again does not rebuild held_orders or take another backup',
    );
    closeDatabase();

    const idealHeld = buildIdealSchemaDb();
    const idealHeldColumns = idealHeld.prepare('PRAGMA table_info(held_orders)').all() as any[];
    assert(
      idealHeldColumns.find((column) => column.name === 'table_id')?.notnull === 0 &&
        idealHeldColumns.find((column) => column.name === 'order_type')?.dflt_value === "'dine_in'",
      'a fresh install has the any-order held_orders shape',
    );
    idealHeld.close();
  }

  // A database newer than this build is still refused, never rewritten.
  freshDir('newer');
  initDatabase();
  getDatabase().pragma(`user_version = ${UPSTREAM_TARGET + 1}`);
  closeDatabase();
  let mismatch = false;
  try {
    initDatabase();
  } catch (error) {
    mismatch = error instanceof SchemaVersionMismatchError;
  }
  assert(mismatch, 'a newer database is reported as newer, not rewritten');
  try {
    closeDatabase();
  } catch {}

  fs.rmSync(activeTestDir, { recursive: true, force: true });
  console.log(`\n${passed}/${passed} passed`);
}

main();
