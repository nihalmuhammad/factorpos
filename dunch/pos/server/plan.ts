// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * What this shop's Dunch plan allows. Dunch says so in every poll and checks it again on its
 * own server; this is what the till shows and hides. Billing never depends on it.
 */
import { getDatabase, getSettingValue } from '../../../main/db';
import { upsertSettings } from '../../../main/routes/auth';
import { readLink } from './link';

export interface DunchPlan {
  state: 'ok' | 'reminder' | 'stopped';
  reason: string | null;
  stopsAt: string | null;
  plan: string;
  payUrl: string | null;
  features: Record<string, boolean>;
}

const PLAN = 'dunch_plan';
const DISCONNECTED = 'dunch_disconnected_at';
const KEEP_AFTER_DISCONNECT_MS = 7 * 24 * 3600_000;

const NOTHING: DunchPlan = {
  state: 'stopped',
  reason: null,
  stopsAt: null,
  plan: '',
  payUrl: null,
  features: {},
};

export function savePlan(plan: DunchPlan): void {
  const text = JSON.stringify(plan);
  if (getSettingValue(PLAN) !== text) upsertSettings(getDatabase(), { [PLAN]: text });
}

/** When Dunch first said it doesn't know this till any more, or null. */
export function disconnectedAt(): string | null {
  return getSettingValue(DISCONNECTED) || null;
}

export function setDisconnected(disconnected: boolean): void {
  if (Boolean(disconnectedAt()) === disconnected) return;
  const at = disconnected ? new Date().toISOString() : '';
  upsertSettings(getDatabase(), { [DISCONNECTED]: at });
}

/**
 * The last thing Dunch said, however long ago: no internet never stops anything. Without a
 * connection it is basic billing; a till that was disconnected gets there after 7 days.
 */
export function currentPlan(): DunchPlan {
  let plan: DunchPlan;
  try {
    plan = { ...NOTHING, ...JSON.parse(getSettingValue(PLAN) || '') };
  } catch {
    return NOTHING;
  }
  if (!readLink()) return NOTHING;
  const gone = disconnectedAt();
  if (gone && Date.now() - Date.parse(gone) > KEEP_AFTER_DISCONNECT_MS) {
    return { ...plan, state: 'stopped', reason: 'disconnected' };
  }
  return plan;
}

export function planAllows(feature: string): boolean {
  const plan = currentPlan();
  return plan.state !== 'stopped' && plan.features[feature] === true;
}
