// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** Calls to Dunch (`/api/pos/v1`). The till always calls Dunch, never the other way round. */
import { app } from 'electron';
import { isTestBuild } from './test-build';

const LIVE_URL = 'https://dunch.app/api/pos/v1';

/** The stand-in server or a test site; released apps always use the live address. */
function baseUrl(): string {
  const test = process.env.DUNCH_POS_API;
  return test && isTestBuild() ? test.replace(/\/$/, '') : LIVE_URL;
}

export type DunchAnswer = { ok: boolean; problem?: string; [key: string]: any };

/** Dunch couldn't be reached, or answered with something other than its JSON. */
export class DunchUnreachable extends Error {
  constructor(
    readonly status: number | null,
    message: string,
  ) {
    super(message);
    this.name = 'DunchUnreachable';
  }
}

/** The key is unknown to Dunch: the owner disconnected this POS. */
export class DunchDisconnected extends Error {
  constructor() {
    super('This POS is no longer connected to Dunch');
    this.name = 'DunchDisconnected';
  }
}

export async function callDunch(
  path: string,
  options: { body?: unknown; key?: string; timeoutMs?: number } = {},
): Promise<DunchAnswer> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: {
        'X-Till-Version': app.getVersion(),
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.key ? { Authorization: `Bearer ${options.key}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      redirect: 'error', // the key only ever goes to Dunch's own address
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
  } catch {
    throw new DunchUnreachable(null, 'No answer from Dunch');
  }
  if (response.status === 401 && options.key) throw new DunchDisconnected();
  const answer = (await response.json().catch(() => null)) as DunchAnswer | null;
  if (!answer || typeof answer.ok !== 'boolean') {
    throw new DunchUnreachable(response.status, `Dunch answered ${response.status}`);
  }
  return answer;
}
