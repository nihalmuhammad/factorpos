// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** What this till still has to tell Dunch. Saved first, sent later, in order, never twice. */
import { randomUUID } from 'crypto';
import { getDatabase } from '../../../main/db';

/** Actions, bills and shifts wait for different things, so they never hold each other up. */
export type OutboxQueue = 'actions' | 'bills' | 'shifts';
export type Waiting = { seq: number; id: string; body: Record<string, any>; size: number };

const MAX_BYTES = 1_900_000; // Dunch takes 2 MB a call

export function queueAction(type: string, staff: string, fields: Record<string, unknown> = {}) {
  const at = new Date().toISOString();
  const action = { ...fields, id: randomUUID(), type, at, staff };
  getDatabase()
    .prepare("INSERT INTO dunch_outbox (id, queue, body, created_at) VALUES (?, 'actions', ?, ?)")
    .run(action.id, JSON.stringify(action), at);
}

/** A bill or a shift as it is now. Takes the place of an older state that is still waiting. `mark`: to see later what changed. */
export function queueLatest(
  queue: 'bills' | 'shifts',
  body: { id: string; version: number } & Record<string, unknown>,
  mark: string | null = null,
): void {
  getDatabase()
    .prepare(
      `INSERT INTO dunch_outbox (id, queue, body, mark, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET body = excluded.body, mark = excluded.mark, sent_at = NULL, problem = NULL
       WHERE json_extract(excluded.body, '$.version') > json_extract(dunch_outbox.body, '$.version')`,
    )
    .run(body.id, queue, JSON.stringify(body), mark, new Date().toISOString());
}

/** The next ones to send. `heldType`: actions of that type wait for something else. */
export function nextWaiting(queue: OutboxQueue, max: number, heldType: string | null): Waiting[] {
  const rows = getDatabase()
    .prepare(
      `SELECT seq, id, body FROM dunch_outbox
       WHERE queue = ? AND sent_at IS NULL
         AND (? IS NULL OR json_extract(body, '$.type') <> ?)
       ORDER BY ${queue === 'actions' ? 'seq' : "json_extract(body, '$.version') DESC"} LIMIT ?`,
    )
    .all(queue, heldType, heldType, max) as { seq: number; id: string; body: string }[];
  let bytes = 0;
  return rows
    .map((row) => ({ ...row, size: Buffer.byteLength(row.body), body: JSON.parse(row.body) }))
    .filter((row, index) => (bytes += row.size) <= MAX_BYTES || index === 0);
}

export function waitingCount(queue: OutboxQueue): number {
  const row = getDatabase()
    .prepare('SELECT COUNT(*) AS n FROM dunch_outbox WHERE queue = ? AND sent_at IS NULL')
    .get(queue) as { n: number };
  return row.n;
}

/**
 * Done with it, also when Dunch said no: the next one goes on. Only the version and the
 * reason stay, so no customer's details are left behind. A bill that changed while it was on
 * its way stays in the queue.
 */
export function markSent(row: Waiting, problem: string | null): void {
  const { version, type } = row.body;
  getDatabase()
    .prepare(
      `UPDATE dunch_outbox SET sent_at = ?, problem = ?, body = ?
       WHERE seq = ? AND json_extract(body, '$.version') IS ?`,
    )
    .run(
      new Date().toISOString(),
      problem,
      JSON.stringify({ version, type }),
      row.seq,
      version ?? null,
    );
}

/** Actions are done after a month. Bills and shifts keep their last version. */
export function forgetOldActions(): void {
  getDatabase()
    .prepare("DELETE FROM dunch_outbox WHERE queue = 'actions' AND sent_at < ?")
    .run(new Date(Date.now() - 30 * 24 * 3600_000).toISOString());
}
