// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useEffect, useRef, useState } from 'react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/auth';

export type Answer = { ok: boolean; problem?: string } & Record<string, any>;

/** Asks this till's own server (dunch/pos/server/routes.ts). Never throws. */
export async function dunch(path: string, body?: object): Promise<Answer> {
  try {
    const response = await fetch(`/api/auth/dunch${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    if (response.status === 429) return { problem: 'busy', ...(await response.json()), ok: false };
    const answer = await response.json();
    return { ...answer, ok: response.ok && answer.ok === true };
  } catch {
    return { ok: false, problem: 'failed' };
  }
}

/** The same for a signed-in owner: connecting a till again that is in use. */
async function asOwner(path: string, body: object): Promise<Answer> {
  try {
    return (await api.post(`/dunch${path}`, body)).data;
  } catch (error) {
    const data = (error as { response?: { data?: Answer } }).response?.data;
    return { ...data, ok: false, problem: data?.problem ?? 'failed' };
  }
}

/** Signs in the person a PIN was just made for. */
export function startSession(answer: Answer): void {
  useAuthStore.getState().syncAuthenticatedSession({
    token: answer.access_token,
    user: answer.user,
    currentTenant: answer.tenant,
    tenants: answer.tenants,
  });
}

/**
 * Shows a QR code and waits until it is approved on the owner's phone. Gets a new code when
 * the old one runs out, and keeps trying while there is no internet.
 */
export function useScan(
  what: 'connect' | 'owner-pin',
  onDone: (answer: Answer) => void,
  signedIn = false,
) {
  const [shown, setShown] = useState<Pick<Answer, 'code' | 'qr' | 'supportUrl'> | null>(null);
  const [problem, setProblem] = useState<Answer | null>(null);
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const call = signedIn ? asOwner : dunch;
    const next = (step: () => void, ms: number) => {
      if (live) timer = setTimeout(step, ms);
    };
    const start = async () => {
      const answer = await call(`/${what}/start`, {});
      if (!live) return;
      setShown(
        answer.ok ? { code: answer.code, qr: answer.qr, supportUrl: answer.supportUrl } : null,
      );
      setProblem(answer.ok ? null : answer);
      if (answer.ok) next(check, 3000);
      else next(start, 8000);
    };
    const check = async () => {
      const answer = await call(`/${what}/check`, {});
      if (!live) return;
      if (answer.connected || answer.approved) return done.current(answer);
      if (answer.problem === 'expired' || answer.problem === 'code') return void start();
      setProblem(answer.ok ? null : answer);
      next(check, answer.ok ? 3000 : 8000);
    };
    void start();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [what, signedIn]);

  return { shown, problem };
}
