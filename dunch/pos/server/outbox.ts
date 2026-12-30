// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** What this till still has to tell Dunch. Saved first, sent later, in order, never twice. */
import { randomUUID } from 'crypto';
import { getDatabase } from '../../../main/db';

/** Actions, bills and shifts wait for different things, so they never hold each other up. */
export type OutboxQueue = 'actions' | 'bills' | 'shifts';

export function queueAction(type: string, staff: string, fields: Record<string, unknown> = {}) {
  const at = new Date().toISOString();
  const action = { ...fields, id: randomUUID(), type, at, staff };
  addToOutbox('actions', action.id, action, at);
}

function addToOutbox(queue: OutboxQueue, id: string, body: unknown, at: string): void {
  getDatabase()
    .prepare('INSERT INTO dunch_outbox (id, queue, body, created_at) VALUES (?, ?, ?, ?)')
    .run(id, queue, JSON.stringify(body), at);
}
