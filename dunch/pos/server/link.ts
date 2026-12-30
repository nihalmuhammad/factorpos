// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * This computer's connection to one Dunch store: the key, and what Dunch said about the
 * store when it connected. Kept outside the database, encrypted for this Windows account,
 * so a copied database or backup never carries the key.
 */
import { app, safeStorage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

export interface DunchStore {
  id: string;
  slug: string;
  name: string;
  nameAr?: string | null;
  currency: string;
  countryCode: string;
  timezone: string;
  phone?: string | null;
  address?: string | null;
  vatNumber?: string | null;
  dayEndsAt?: string | null;
}

export interface DunchLink {
  key: string;
  till: { id: string; name: string; manager: string | null };
  store: DunchStore;
  connectedAt: string;
}

const file = () => path.join(app.getPath('userData'), 'dunch-link.enc');

export function canKeepLink(): boolean {
  try {
    return safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

export function readLink(): DunchLink | null {
  try {
    const link = JSON.parse(safeStorage.decryptString(fs.readFileSync(file()))) as DunchLink;
    return link?.key && link.till?.id && link.store?.id ? link : null;
  } catch {
    return null; // none yet, or made on another computer or Windows account: connect again
  }
}

export function saveLink(link: DunchLink): void {
  const target = file();
  const draft = `${target}.new`;
  fs.writeFileSync(draft, safeStorage.encryptString(JSON.stringify(link)), { mode: 0o600 });
  fs.renameSync(draft, target);
}
