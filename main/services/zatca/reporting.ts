/**
 * FactorPOS: reporting signed simplified invoices and credit notes to ZATCA (roadmap
 * phase 6). Decided 2026-11-24: reporting is automatic and cannot be switched off; the
 * accountant reviews each day afterwards and can send waiting documents by hand.
 *
 * Every signed document gets a row in zatca_reporting_jobs in the same transaction that
 * records it. The worker (./reporting-worker.ts) sends due rows; a document without a
 * verdict (offline, ZATCA down, rate limited, credentials refused) is retried with
 * backoff. ZATCA's verdict is final for the row: reported, reported with warnings, or
 * rejected (fix with a credit note). Simplified documents must be reported within
 * 24 hours of issue (BR-KSA-98), so the summary flags documents approaching that limit.
 */
import type { getDatabase } from '../../db';
import { loadSigningCredential, loadReportingAuth } from './credentials';
import { localIssueDateTime } from './document';
import { errorMessage, FatooraError, type FatooraClient, type ReportingResult } from './fatoora';

type Database = ReturnType<typeof getDatabase>;

export type ReportingStatus = 'pending' | 'reported' | 'warning' | 'rejected' | 'review';

const HOUR_MS = 3_600_000;
/** Warn this long after issue when a document is still not reported (limit: 24 h). */
export const REPORTING_WARN_AFTER_MS = 12 * HOUR_MS;
export const REPORTING_LIMIT_MS = 24 * HOUR_MS;
const MAX_BACKOFF_MS = HOUR_MS;

/** SQLite `YYYY-MM-DD HH:MM:SS` (UTC) or ISO → Date. */
export function parseUtc(value: string): Date {
  const text = String(value).trim();
  return new Date(/^\d{4}-\d{2}-\d{2} /.test(text) ? `${text.replace(' ', 'T')}Z` : text);
}

const sqlTime = (date: Date) => date.toISOString().replace('T', ' ').replace(/\..*$/, '');

function hasJobsTable(db: Database): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'zatca_reporting_jobs'")
      .get(),
  );
}

/** Queues a newly signed document; call inside the transaction that records it. */
export function enqueueReport(db: Database, documentId: string, createdAt: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO zatca_reporting_jobs (document_id, status, attempt_count, next_attempt_at, updated_at)
     VALUES (?, 'pending', 0, ?, ?)`,
  ).run(documentId, createdAt, createdAt);
}

/** Delay before the next try after `attempts` failed tries: 1, 2, 4 … minutes, at most 1 h. */
export function backoffMs(attempts: number): number {
  return Math.min(60_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
}

/** Spreads a delay by ±20% so waiting documents (and tills) do not retry in step. */
export function withJitter(ms: number, random: () => number = Math.random): number {
  return Math.round(ms * (0.8 + 0.4 * random()));
}

// ─── Shared pause when ZATCA is limiting or unreachable (8 Dec 2026 outage) ───
//
// ZATCA's gateway sits behind Cloudflare, which blocks an IP address for a while when it
// sends too many calls (429 / error 1015, or a 403 "Attention Required" page). Every
// document shares that IP, so the first such answer pauses reporting for all of them,
// stops the round, and the pause grows while the blocks continue. After a pause,
// documents go a few per round until ZATCA answers normally again.

const PAUSE_KEY = 'zatca_reporting_pause';
/** First pause; doubles on each block in a row (15, 30, 60 min), at most an hour. */
export const PAUSE_BASE_MS = 15 * 60_000;
/** A Retry-After longer than this is treated as this (a wrong header must not stop reporting for a day). */
const MAX_RETRY_AFTER_MS = 6 * HOUR_MS;
/** Documents per round normally, and right after a pause. */
export const ROUND_SIZE = 20;
export const RECOVERY_ROUND_SIZE = 3;
/** Gap between two documents in one round. */
export const REQUEST_GAP_MS = 1_000;

interface PauseState {
  /** UTC SQL time the pause ends, or null when not paused. */
  until: string | null;
  /** Blocks in a row; each round that gets answers takes one off. */
  strikes: number;
  reason: string | null;
}

function readPause(db: Database): PauseState {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(PAUSE_KEY) as
    | { value: string | null }
    | undefined;
  try {
    const value = row?.value ? (JSON.parse(row.value) as Partial<PauseState>) : {};
    return {
      until: typeof value.until === 'string' ? value.until : null,
      strikes: Number.isInteger(value.strikes) ? Math.max(0, Number(value.strikes)) : 0,
      reason: typeof value.reason === 'string' ? value.reason : null,
    };
  } catch {
    return { until: null, strikes: 0, reason: null };
  }
}

function writePause(db: Database, state: PauseState, stamp: string): void {
  db.prepare('INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)').run(
    PAUSE_KEY,
    JSON.stringify(state),
    stamp,
  );
}

/** How long to pause after a block: ZATCA's Retry-After when given, else 15/30/60 min. */
export function pauseMs(
  strikes: number,
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  // Jitter only lengthens the pause, so tills behind one IP do not all return together.
  const spread = (ms: number) => Math.round(ms * (1 + 0.2 * random()));
  if (retryAfterMs && retryAfterMs > 0) return spread(Math.min(retryAfterMs, MAX_RETRY_AFTER_MS));
  return spread(Math.min(PAUSE_BASE_MS * 2 ** Math.max(0, strikes - 1), MAX_BACKOFF_MS));
}

/**
 * An answer that means "slow down" or "not reachable": rate limited (429), a server or
 * gateway error (5xx), a timeout or network failure (reported as 503), or a web page
 * instead of FATOORA's JSON (Cloudflare blocks, including 403).
 */
export function isThrottleError(error: unknown): error is FatooraError {
  return (
    error instanceof FatooraError &&
    (error.status === 429 || error.status >= 500 || error.errorPage)
  );
}

/** When the shared pause ends, if reporting is paused at `now`. */
export function reportingPausedUntil(db: Database, now = new Date()): string | null {
  const { until } = readPause(db);
  return until && parseUtc(until).getTime() > now.getTime() ? until : null;
}

interface DueJob {
  document_id: string;
  attempt_count: number;
  environment: string;
  invoice_hash: string;
  signed_xml: string;
  counter: number;
}

export interface ReportRunResult {
  attempted: number;
  reported: number;
  warnings: number;
  rejected: number;
  retrying: number;
  /** Set while reporting is paused (ZATCA limiting or unreachable): the next try (UTC). */
  pausedUntil: string | null;
  /** Due documents left for a later round (paused, or more than one round holds). */
  deferred: number;
}

export const emptyRunResult = (): ReportRunResult => ({
  attempted: 0,
  reported: 0,
  warnings: 0,
  rejected: 0,
  retrying: 0,
  pausedUntil: null,
  deferred: 0,
});

// ZATCA's answer to a document it already holds, e.g. "Invoice-Errors: Invoice Hash
// Previously Submitted". Not the previous-invoice-hash (PIH) rules, which never say
// "previously submitted".
const DUPLICATE_HASH =
  /invoice[\s_-]*hash[\s_-]*(?:was[\s_-]*|has[\s_-]*been[\s_-]*)?previously[\s_-]*submitted/i;

export const DUPLICATE_RESEND_NOTE = 'Already with ZATCA (duplicate on resend)';

/**
 * True when every error ZATCA gave says this invoice hash was already submitted: an
 * earlier send got through but its reply was lost (502, timeout), so the document is
 * reported. Any other error alongside it still needs a person to check.
 */
export function isDuplicateResend(errors: unknown): boolean {
  return (
    Array.isArray(errors) &&
    errors.length > 0 &&
    errors.every((error) => typeof error === 'string' && DUPLICATE_HASH.test(error))
  );
}

function verdictStatus(result: ReportingResult): ReportingStatus {
  if (result.reportingStatus === 'REPORTED') {
    return result.status === 'WARNING' || result.warnings.length > 0 ? 'warning' : 'reported';
  }
  if (isDuplicateResend(result.errors)) return 'reported';
  if (result.httpStatus === 409) return 'review'; // a conflict ZATCA did not explain as reported
  return 'rejected';
}

/**
 * One-time repair for documents stored as rejected or "needs checking" only because
 * ZATCA refused a resend as a duplicate (before FactorPOS understood that reply). Safe
 * to run on every start: it touches nothing else. Returns how many were moved.
 */
export function settleDuplicateResends(db: Database, now = new Date()): number {
  if (!hasJobsTable(db)) return 0;
  const rows = db
    .prepare(
      `SELECT document_id, response_json FROM zatca_reporting_jobs
       WHERE status IN ('rejected', 'review') AND response_json LIKE '%previously%submitted%'`,
    )
    .all() as Array<{ document_id: string; response_json: string }>;
  const update = db.prepare(
    `UPDATE zatca_reporting_jobs SET status = 'reported', next_attempt_at = NULL,
       response_json = ?, updated_at = ?
     WHERE document_id = ? AND status IN ('rejected', 'review')`,
  );
  let moved = 0;
  db.transaction(() => {
    for (const row of rows) {
      let response: Record<string, unknown>;
      try {
        response = JSON.parse(row.response_json);
      } catch {
        continue; // not a stored verdict; leave it for a person
      }
      if (!isDuplicateResend(response?.errors)) continue;
      update.run(
        JSON.stringify({ ...response, duplicateResend: true }),
        sqlTime(now),
        row.document_id,
      );
      moved += 1;
    }
  })();
  return moved;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Sends one round of due documents (oldest counter first), a few at a time with a gap
 * between them. With `documentIds`, sends those now, rejected or review ones included
 * (the accountant's retry). Nothing is sent while reporting is paused, by hand or not.
 */
export async function reportDueDocuments(
  db: Database,
  clientFor: (environment: string) => FatooraClient,
  options: {
    now?: Date;
    limit?: number;
    documentIds?: string[];
    /** Make every waiting document due now, ignoring the retry schedule (sent by hand). */
    ignoreSchedule?: boolean;
    gapMs?: number;
    random?: () => number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<ReportRunResult> {
  const result = emptyRunResult();
  if (!hasJobsTable(db)) return result;
  const now = options.now ?? new Date();
  const random = options.random ?? Math.random;
  const sleep = options.sleep ?? defaultSleep;
  const gapMs = options.gapMs ?? REQUEST_GAP_MS;
  const ids = options.documentIds ?? [];
  const pause = readPause(db);
  const roundSize = Math.min(
    options.limit ?? ROUND_SIZE,
    pause.strikes > 0 ? RECOVERY_ROUND_SIZE : ROUND_SIZE,
  );

  const pausedUntil = reportingPausedUntil(db, now);
  if (pausedUntil) {
    result.pausedUntil = pausedUntil;
    result.deferred = ids.length > 0 ? ids.length : countDue(db, now, options.ignoreSchedule);
    return result;
  }
  if (options.ignoreSchedule && ids.length === 0) {
    // Sent by hand: this round takes the oldest; the worker sends the rest in its next
    // rounds instead of all of them in one burst.
    db.prepare(
      `UPDATE zatca_reporting_jobs SET next_attempt_at = ?
       WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at > ?)`,
    ).run(sqlTime(now), sqlTime(now));
  }

  const jobs = (
    ids.length > 0
      ? db
          .prepare(
            `SELECT j.document_id, j.attempt_count, d.environment, d.invoice_hash, d.signed_xml, d.counter
             FROM zatca_reporting_jobs j JOIN zatca_fiscal_documents d ON d.id = j.document_id
             WHERE j.status IN ('pending', 'rejected', 'review') AND d.signed_xml IS NOT NULL
               AND j.document_id IN (${ids.map(() => '?').join(',')})
             ORDER BY d.environment, d.counter`,
          )
          .all(...ids)
      : db
          .prepare(
            `SELECT j.document_id, j.attempt_count, d.environment, d.invoice_hash, d.signed_xml, d.counter
             FROM zatca_reporting_jobs j JOIN zatca_fiscal_documents d ON d.id = j.document_id
             WHERE j.status = 'pending' AND d.signed_xml IS NOT NULL
               AND (j.next_attempt_at IS NULL OR j.next_attempt_at <= ?)
             ORDER BY d.environment, d.counter`,
          )
          .all(sqlTime(now))
  ) as DueJob[];
  const round = jobs.slice(0, roundSize);
  result.deferred = jobs.length - round.length;

  const update = db.prepare(
    `UPDATE zatca_reporting_jobs
     SET status = ?, attempt_count = attempt_count + 1, next_attempt_at = ?, response_json = ?, updated_at = ?
     WHERE document_id = ?`,
  );
  const auths = new Map<string, { certificate: string; secret: string } | null>();
  let answered = 0;
  let sent = 0;
  for (const [index, job] of round.entries()) {
    if (!auths.has(job.environment))
      auths.set(job.environment, loadReportingAuth(db, job.environment));
    const auth = auths.get(job.environment);
    const uuid =
      /<cbc:UUID>([0-9a-f-]{36})<\/cbc:UUID>/.exec(job.signed_xml)?.[1] ?? job.document_id;
    if (!auth) {
      result.attempted += 1;
      const message = loadSigningCredential(db, job.environment)
        ? 'This till has a signing certificate but no ZATCA API secret; onboard it to report'
        : 'This till is not onboarded with ZATCA';
      update.run(
        'pending',
        sqlTime(new Date(now.getTime() + withJitter(MAX_BACKOFF_MS, random))),
        JSON.stringify({ error: message }),
        sqlTime(new Date()),
        job.document_id,
      );
      result.retrying += 1;
      continue;
    }
    if (sent > 0 && gapMs > 0) await sleep(gapMs);
    sent += 1;
    result.attempted += 1;
    const stamp = sqlTime(new Date());
    try {
      const verdict = await clientFor(job.environment).reportInvoice(auth, {
        invoiceHash: job.invoice_hash,
        uuid,
        xml: job.signed_xml,
      });
      answered += 1;
      const status = verdictStatus(verdict);
      const duplicate = status === 'reported' && isDuplicateResend(verdict.errors);
      if (duplicate) console.info(`[ZATCA] ${job.document_id}: ${DUPLICATE_RESEND_NOTE}`);
      update.run(
        status,
        null,
        JSON.stringify(duplicate ? { ...verdict, duplicateResend: true } : verdict),
        stamp,
        job.document_id,
      );
      if (status === 'reported') result.reported += 1;
      else if (status === 'warning') result.warnings += 1;
      else result.rejected += 1;
    } catch (error: unknown) {
      const message = errorMessage(error);
      const httpStatus = error instanceof FatooraError ? error.status : null;
      result.retrying += 1;
      if (isThrottleError(error)) {
        // Stop here: every further call in this round would extend the block.
        const strikes = pause.strikes + 1;
        const until = sqlTime(
          new Date(now.getTime() + pauseMs(strikes, error.retryAfterMs, random)),
        );
        writePause(db, { until, strikes, reason: message }, stamp);
        update.run(
          'pending',
          until,
          JSON.stringify({ error: message, httpStatus }),
          stamp,
          job.document_id,
        );
        result.pausedUntil = until;
        result.deferred += round.length - index - 1;
        return result;
      }
      // An answer without a verdict (e.g. credentials refused): this document waits.
      answered += 1;
      const retryAt = new Date(
        now.getTime() + withJitter(backoffMs(job.attempt_count + 1), random),
      );
      update.run(
        'pending',
        sqlTime(retryAt),
        JSON.stringify({ error: message, httpStatus }),
        stamp,
        job.document_id,
      );
    }
  }
  // ZATCA answered normally: ease back towards full rounds, one step per round.
  if (answered > 0 && (pause.strikes > 0 || pause.until)) {
    writePause(
      db,
      { until: null, strikes: Math.max(0, pause.strikes - 1), reason: null },
      sqlTime(new Date()),
    );
  }
  return result;
}

function countDue(db: Database, now: Date, ignoreSchedule?: boolean): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM zatca_reporting_jobs
       WHERE status = 'pending' AND (? = 1 OR next_attempt_at IS NULL OR next_attempt_at <= ?)`,
    )
    .get(ignoreSchedule ? 1 : 0, sqlTime(now)) as { n: number };
  return row.n;
}

export interface ReportingDocument {
  id: string;
  counter: number;
  type: 'simplified_invoice' | 'simplified_credit_note';
  number: string;
  billId: number | null;
  environment: string;
  issuedAt: string;
  issueDate: string;
  issueTime: string;
  totalWithVatMinor: number;
  vatMinor: number;
  status: ReportingStatus;
  attempts: number;
  nextAttemptAt: string | null;
  errors: string[];
  warnings: string[];
  lastError: string | null;
  hoursSinceIssue: number;
  reviewedAt: string | null;
  reviewedBy: string | null;
  /** Reported: ZATCA refused a resend because an earlier send already got through. */
  alreadyReported: boolean;
}

function documentNumber(xml: string): string {
  const afterProfile = xml.indexOf('<cbc:ProfileID>');
  return /<cbc:ID>([^<]*)<\/cbc:ID>/.exec(xml.slice(afterProfile))?.[1] ?? '';
}

interface DocumentRow {
  id: string;
  counter: number;
  document_type: ReportingDocument['type'];
  bill_id: number | null;
  environment: string;
  issued_at: string;
  total_with_vat_minor: number;
  vat_minor: number;
  signed_xml: string | null;
  status: ReportingStatus | null;
  attempt_count: number | null;
  next_attempt_at: string | null;
  response_json: string | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
}

function toDocument(row: DocumentRow, timezone: string, now: Date): ReportingDocument {
  const response = (row.response_json ? JSON.parse(row.response_json) : {}) as {
    errors?: unknown;
    warnings?: unknown;
    error?: unknown;
    duplicateResend?: unknown;
  };
  const alreadyReported = row.status === 'reported' && response.duplicateResend === true;
  const local = localIssueDateTime(row.issued_at, timezone);
  return {
    id: row.id,
    counter: row.counter,
    type: row.document_type,
    number: documentNumber(row.signed_xml ?? ''),
    billId: row.bill_id ?? null,
    environment: row.environment,
    issuedAt: row.issued_at,
    issueDate: local.date,
    issueTime: local.time,
    totalWithVatMinor: row.total_with_vat_minor,
    vatMinor: row.vat_minor,
    status: (row.status ?? 'pending') as ReportingStatus,
    attempts: row.attempt_count ?? 0,
    nextAttemptAt: row.next_attempt_at ?? null,
    errors: !alreadyReported && Array.isArray(response.errors) ? response.errors : [],
    warnings: Array.isArray(response.warnings) ? response.warnings : [],
    lastError: typeof response.error === 'string' ? response.error : null,
    hoursSinceIssue: Math.max(0, (now.getTime() - parseUtc(row.issued_at).getTime()) / HOUR_MS),
    reviewedAt: row.reviewed_at ?? null,
    reviewedBy: row.reviewed_by ?? null,
    alreadyReported,
  };
}

const DOCUMENT_COLUMNS = `d.id, d.counter, d.document_type, d.bill_id, d.environment, d.issued_at,
  d.total_with_vat_minor, d.vat_minor, d.signed_xml, j.status, j.attempt_count, j.next_attempt_at,
  j.response_json, j.reviewed_at, j.reviewed_by`;

/** The documents issued on a local calendar day (the ZATCA issue date), in counter order. */
export function documentsForDay(
  db: Database,
  date: string,
  timezone: string,
  now = new Date(),
): ReportingDocument[] {
  if (!hasJobsTable(db)) return [];
  // Issue dates are local; take a UTC window a day wider each side, then filter exactly.
  const start = new Date(`${date}T00:00:00Z`);
  const from = sqlTime(new Date(start.getTime() - 24 * HOUR_MS));
  const to = sqlTime(new Date(start.getTime() + 48 * HOUR_MS));
  const rows = db
    .prepare(
      `SELECT ${DOCUMENT_COLUMNS} FROM zatca_fiscal_documents d
       LEFT JOIN zatca_reporting_jobs j ON j.document_id = d.id
       WHERE d.issued_at >= ? AND d.issued_at < ? ORDER BY d.created_at, d.counter`,
    )
    .all(from, to) as DocumentRow[];
  return rows.map((row) => toDocument(row, timezone, now)).filter((doc) => doc.issueDate === date);
}

export interface ReportingSummary {
  waiting: number;
  /** Waiting for more than 12 hours: report before the 24-hour limit. */
  nearLimit: number;
  /** Waiting for more than 24 hours: past ZATCA's limit. */
  overdue: number;
  rejected: number;
  warnings: number;
  oldestWaitingIssuedAt: string | null;
  lastError: string | null;
  /** Reporting is paused until this UTC time (ZATCA limiting or unreachable). */
  pausedUntil: string | null;
}

/** What needs attention across all days (for alerts). */
export function reportingSummary(db: Database, now = new Date()): ReportingSummary {
  const summary: ReportingSummary = {
    waiting: 0,
    nearLimit: 0,
    overdue: 0,
    rejected: 0,
    warnings: 0,
    oldestWaitingIssuedAt: null,
    lastError: null,
    pausedUntil: null,
  };
  if (!hasJobsTable(db)) return summary;
  summary.pausedUntil = reportingPausedUntil(db, now);
  const waiting = db
    .prepare(
      `SELECT d.issued_at, j.response_json FROM zatca_reporting_jobs j
       JOIN zatca_fiscal_documents d ON d.id = j.document_id
       WHERE j.status = 'pending' ORDER BY d.issued_at, d.counter`,
    )
    .all() as Array<{ issued_at: string; response_json: string | null }>;
  for (const row of waiting) {
    summary.waiting += 1;
    const age = now.getTime() - parseUtc(row.issued_at).getTime();
    if (age > REPORTING_LIMIT_MS) summary.overdue += 1;
    else if (age > REPORTING_WARN_AFTER_MS) summary.nearLimit += 1;
    summary.oldestWaitingIssuedAt ??= row.issued_at;
    if (row.response_json) {
      const error = JSON.parse(row.response_json)?.error;
      if (typeof error === 'string') summary.lastError = error;
    }
  }
  const counts = db
    .prepare(
      `SELECT status, COUNT(*) AS n FROM zatca_reporting_jobs
       WHERE status IN ('rejected', 'review', 'warning') AND reviewed_at IS NULL GROUP BY status`,
    )
    .all() as Array<{ status: string; n: number }>;
  for (const row of counts) {
    if (row.status === 'warning') summary.warnings += row.n;
    else summary.rejected += row.n;
  }
  return summary;
}

/** Marks every document issued on `date` as reviewed by `reviewer`. Returns how many. */
export function markDayReviewed(
  db: Database,
  date: string,
  timezone: string,
  reviewer: string,
  now = new Date(),
): number {
  const ids = documentsForDay(db, date, timezone, now).map((doc) => doc.id);
  if (ids.length === 0) return 0;
  const stamp = sqlTime(now);
  const update = db.prepare(
    `UPDATE zatca_reporting_jobs SET reviewed_at = ?, reviewed_by = ?, updated_at = ?
     WHERE document_id = ?`,
  );
  db.transaction(() => {
    for (const id of ids) update.run(stamp, reviewer, stamp, id);
  })();
  return ids.length;
}
