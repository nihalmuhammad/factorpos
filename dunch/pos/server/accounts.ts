// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/** The people who sign in on a connected till: the owner, and the manager who set it up. */
import bcrypt from 'bcryptjs';
import { randomBytes, randomUUID } from 'crypto';
import {
  getDatabase,
  getSettingValue,
  nextTokensValidAfterTimestamp,
  now,
  recordAuthAudit,
} from '../../../main/db';
import { getCountryByCode, getCurrencySymbol, isValidTimeZone } from '../../../main/countries';
import { normalizeOptionalPhone } from '../../../main/lib/phone';
import {
  invalidateUserAuthCache,
  normalizeIpForPinRateLimit,
  resetSuccessfulLogin,
} from '../../../main/middleware/security';
import { upsertSettings } from '../../../main/routes/auth';
import { countryConfirmationPatch } from '../../../main/services/country-provenance';
import { isSupportedCurrencyCode } from '../../../shared/currencies';
import { FACTORPOS_DEFAULTS } from '../../../shared/factorpos-defaults';
import type { DunchLink } from './link';

export interface PosUser {
  id: string;
  name: string;
  email: string;
  role: string;
  pin_hash: string | null;
}

export function userCount(): number {
  return (getDatabase().prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n;
}

export function findOwner(): PosUser | undefined {
  return getDatabase()
    .prepare(
      `SELECT id, name, email, role, pin_hash FROM users
       WHERE role = 'owner' AND is_active = 1 ORDER BY created_at LIMIT 1`,
    )
    .get() as PosUser | undefined;
}

/** Nobody signs in with a password on Dunch POS, so nobody knows this one. */
export const unknownPassword = () => `Aa1!${randomBytes(32).toString('base64url')}`;

/** The database wants an email for everyone; .invalid can never receive mail. */
export const standInEmail = () => `${randomUUID()}@pos.invalid`;

function addUser(name: string, role: 'owner' | 'manager', pinHash: string | null): PosUser {
  const id = randomUUID();
  const email = standInEmail();
  getDatabase()
    .prepare(
      `INSERT INTO users (id, name, email, password, role, pin_hash, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(id, name, email, bcrypt.hashSync(unknownPassword(), 10), role, pinHash, now(), now());
  return { id, name, email, role, pin_hash: pinHash };
}

/** Why the store's details can't be used on this till, or null. */
export function storeProblem(link: DunchLink): string | null {
  const { countryCode, currency, timezone } = link.store;
  if (!getCountryByCode(countryCode)) return 'country';
  if (!isSupportedCurrencyCode(currency)) return 'currency';
  return isValidTimeZone(timezone) ? null : 'timezone';
}

/**
 * First start: the shop's details from Dunch, the owner, and the manager when the owner is
 * away. The owner is added without a PIN then, and makes one by scanning later.
 */
export function createFirstUsers(link: DunchLink, pin: string, language?: string): PosUser {
  const { store, till } = link;
  const country = getCountryByCode(store.countryCode)!;
  const phone = store.phone ? normalizeOptionalPhone(store.phone, country.code) : null;
  const address = store.address?.trim() || '';
  const pinHash = bcrypt.hashSync(pin, 10);
  const db = getDatabase();

  return db.transaction(() => {
    if (userCount() > 0) throw new Error('This POS is already set up');
    const owner = addUser('Owner', 'owner', till.manager ? null : pinHash);
    const first = till.manager ? addUser(till.manager, 'manager', pinHash) : owner;
    // "Ask your manager for a new PIN": FactorPOS leaves that to the owner unless told otherwise.
    db.prepare(
      `INSERT OR IGNORE INTO role_permission_overrides (role, permission_id, effect, updated_by)
       VALUES ('manager', 'staff.credentials.reset', 'allow', ?)`,
    ).run(owner.id);
    upsertSettings(db, {
      business_name: store.name,
      business_type: 'restaurant',
      country: country.code,
      currency: store.currency,
      currency_symbol: getCurrencySymbol(store.currency, country.locale),
      timezone: store.timezone,
      language,
      business_address: address,
      address,
      business_phone: phone?.valid ? phone.e164 : undefined,
      phone: phone?.valid ? phone.e164 : undefined,
      tax_registration_number: store.vatNumber || undefined,
      tax_registered: store.vatNumber ? 'true' : 'false',
      number_digits: FACTORPOS_DEFAULTS.numberDigits,
      business_day_start_time: store.dayEndsAt || undefined,
      billing_type: 'prepaid',
      tables_required: 'false',
      service_model: 'qsr',
      setup_profile: 'empty',
      onboarding_completed: 'true',
      ...countryConfirmationPatch(country.code, getSettingValue('country'), true),
      split_checks_enabled: 'false',
      cloud_sync_enabled: '0', // FloCafe's cloud; Dunch has its own connection
      cloud_services_disabled_by_user: 'true',
    });
    return first;
  })();
}

/** A new PIN for the owner. Signs the owner out everywhere and lifts a "too many tries" lock. */
export function setOwnerPin(owner: PosUser, pin: string, via: string, ip: string): PosUser {
  const pinHash = bcrypt.hashSync(pin, 10);
  const db = getDatabase();
  db.prepare(
    'UPDATE users SET pin_hash = ?, tokens_valid_after = ?, updated_at = ? WHERE id = ?',
  ).run(pinHash, nextTokensValidAfterTimestamp(), now(), owner.id);
  invalidateUserAuthCache(owner.id);
  resetSuccessfulLogin(`${normalizeIpForPinRateLimit(ip)}:pin:${owner.id}`);
  recordAuthAudit(db, {
    userId: owner.id,
    eventType: 'owner_pin_reset',
    outcome: 'success',
    ipAddress: ip,
    details: { via },
  });
  return { ...owner, pin_hash: pinHash };
}
