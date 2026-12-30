// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Support tickets go to Dunch, which emails them to its team. They wait in the same
 * support_ticket_outbox as in FactorPOS, so the Support screen shows them as before. Also when
 * the plan isn't paid: that may be what the ticket is about.
 */
import { getDatabase, now } from '../../../main/db';
import { REFUSED_TICKET } from '../../../main/services/factorpos-ticket-relay';
import { callDunch, DunchRefused, DunchUnreachable, type DunchAnswer } from './client';
import type { DunchLink } from './link';

const WAIT_MS = 10_000;
const GAP_MS = 1000;

interface Ticket {
  client_ticket_id: string;
  payload: string;
  created_at: string;
}

function toDunch({ client_ticket_id, payload, created_at }: Ticket) {
  const ticket = JSON.parse(payload);
  return {
    id: client_ticket_id,
    at: `${created_at.replace(' ', 'T')}Z`,
    subject: ticket.subject,
    message: ticket.message,
    importance: ticket.severity,
    about: ticket.event_code,
    errorId: ticket.correlation_id,
    contact: ticket.contact,
    details: ticket.diagnostics,
    log: ticket.log_tail,
  };
}

/** Sends the oldest waiting ticket. Every failure except a refusal leaves it waiting. */
export async function sendTicket(link: DunchLink): Promise<number> {
  const db = getDatabase();
  const ticket = db
    .prepare(
      `SELECT client_ticket_id, payload, created_at FROM support_ticket_outbox
        WHERE status <> 'delivered' AND last_error IS NOT ?
        ORDER BY updated_at, created_at LIMIT 1`,
    )
    .get(REFUSED_TICKET) as Ticket | undefined;
  if (!ticket) return WAIT_MS;
  const save = (status: string, code: string | null, problem: string | null) =>
    getDatabase()
      .prepare(
        `UPDATE support_ticket_outbox
            SET status = ?, support_code = ?, last_error = ?, updated_at = ?,
                delivered_at = CASE WHEN ? = 'delivered' THEN ? END
          WHERE client_ticket_id = ?`,
      )
      .run(status, code, problem, now(), status, now(), ticket.client_ticket_id);

  let answer: DunchAnswer;
  try {
    const body = toDunch(ticket);
    answer = await callDunch('/tickets', { key: link.key, body, timeoutMs: 30_000 });
    if (!answer.ok || typeof answer.supportCode !== 'string') {
      throw new DunchUnreachable(200, answer.problem || 'no support code');
    }
  } catch (error) {
    if (!(error instanceof DunchRefused) && !(error instanceof SyntaxError)) {
      save('failed', null, error instanceof Error ? error.message : String(error));
      throw error;
    }
    console.error(`[Dunch] Ticket ${ticket.client_ticket_id} can't be read by Dunch`);
    save('failed', null, REFUSED_TICKET);
    return GAP_MS;
  }
  save('delivered', answer.supportCode, null);
  return GAP_MS;
}
