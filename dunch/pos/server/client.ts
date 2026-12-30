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
    readonly retryAfterMs: number | null = null,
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

/** Dunch can't read what this till sent. Sending the same again won't help. */
export class DunchRefused extends Error {
  constructor() {
    super('Dunch answered 400');
    this.name = 'DunchRefused';
  }
}

interface CallOptions {
  body?: unknown;
  key?: string;
  timeoutMs?: number;
}

function retryAfterMs(response: Response): number | null {
  const seconds = Number(response.headers.get('retry-after') ?? NaN);
  return seconds > 0 ? Math.min(seconds, 3600) * 1000 : null;
}

export async function callDunch(path: string, options: CallOptions = {}): Promise<DunchAnswer> {
  return (await callDunchTagged(path, options)).answer!;
}

/** With `etag` from the last answer: `answer` is null when nothing changed since. */
export async function callDunchTagged(
  path: string,
  options: CallOptions & { etag?: string | null } = {},
): Promise<{ answer: DunchAnswer | null; etag: string | null }> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl()}${path}`, {
      method: options.body === undefined ? 'GET' : 'POST',
      headers: {
        'X-Till-Version': app.getVersion(),
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.etag ? { 'If-None-Match': options.etag } : {}),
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
  if (response.status === 304 && options.etag) return { answer: null, etag: options.etag };
  if (response.status === 400 && options.key) throw new DunchRefused();
  const answer = (await response.json().catch(() => null)) as DunchAnswer | null;
  if (!answer || typeof answer.ok !== 'boolean' || response.status >= 500) {
    throw new DunchUnreachable(
      response.status,
      `Dunch answered ${response.status}`,
      retryAfterMs(response),
    );
  }
  return { answer, etag: response.headers.get('etag') };
}
