// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

/**
 * Test installers (built with DUNCH_TEST_BUILD=1) can be set up without a Dunch store and
 * can be pointed at a test server. Released ones can't: an environment variable or a file on
 * the shop's computer must not change where the key goes.
 */
import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import type { DunchLink } from './link';

let cached: boolean | null = null;

export function isTestBuild(): boolean {
  if (cached === null) {
    try {
      const file = path.join(app.getAppPath(), 'package.json');
      cached = JSON.parse(fs.readFileSync(file, 'utf8')).dunchTestBuild === true;
    } catch {
      cached = false;
    }
    cached ||= !app.isPackaged;
  }
  return cached;
}

/** What a test installer uses when it is set up without Dunch. Never saved as a connection. */
export const TEST_STORE: DunchLink = {
  key: '',
  till: { id: 'test', name: 'Test POS', manager: null },
  store: {
    id: 'test',
    slug: 'test',
    name: 'Test Kitchen',
    nameAr: null,
    currency: 'SAR',
    countryCode: 'SA',
    timezone: 'Asia/Riyadh',
    phone: null,
    address: null,
    vatNumber: null,
    dayEndsAt: null,
  },
  connectedAt: '',
};
