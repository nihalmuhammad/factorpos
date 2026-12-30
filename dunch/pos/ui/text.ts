// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

import { useCallback } from 'react';
import english from '../messages/en.json';

export type TextKey = keyof typeof english;
export type Text = (key: TextKey, values?: Record<string, string | number>) => string;

/** Dunch POS's own words. English until the Arabic ones are in (dunch/pos/messages). */
export function useText(): Text {
  return useCallback(
    (key, values) => english[key].replace(/\{(\w+)\}/g, (_, name) => String(values?.[name] ?? '')),
    [],
  );
}

/** The sentence for an answer that isn't ok. */
export function problemText(text: Text, answer: Record<string, any>, retrying = false): string {
  let code = answer.problem === 'offline' && !retrying ? 'offlineOnce' : answer.problem;
  if (code === 'taken' && !answer.acceptedBy) code = 'takenElsewhere';
  const key = `problem.${code}` as TextKey;
  return text(key in english ? key : 'problem.failed', answer);
}
