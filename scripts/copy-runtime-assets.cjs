'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');

function buildIdentity() {
  try {
    const commit = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();
    if (!/^[0-9a-f]{40}$/i.test(commit))
      return { schema_version: 1, build_id: 'unknown', source_commit: null };
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
      cwd: root,
      encoding: 'utf8',
    });
    if (status.trim()) return { schema_version: 1, build_id: 'custom', source_commit: null };
    return { schema_version: 1, build_id: commit, source_commit: commit };
  } catch {
    return { schema_version: 1, build_id: 'unknown', source_commit: null };
  }
}

fs.copyFileSync(
  path.join(__dirname, '../main/baileys-loader.cjs'),
  // Compiled main output lives at dist/main/ (rootDir is the repo root since
  // shared/print was added, #441); whatsapp.js requires this sibling file.
  path.join(__dirname, '../dist/main/baileys-loader.cjs'),
);

// Only the release workflows set FLO_OFFICIAL_RELEASE=1 and the PostHog project; product analytics
// counts no other build.
fs.writeFileSync(
  path.join(root, 'dist/main/build-identity.json'),
  JSON.stringify({
    ...buildIdentity(),
    official_release: process.env.FLO_OFFICIAL_RELEASE === '1',
    posthog_project_token: process.env.POSTHOG_PROJECT_TOKEN?.trim() || null,
    posthog_host: process.env.POSTHOG_HOST?.trim() || null,
    // FactorPOS: Submit Ticket goes to the owner's Apps Script web app (see
    // scripts/support-ticket-apps-script). Set only by the FactorPOS release workflow.
    support_ticket_url: process.env.FACTORPOS_SUPPORT_TICKET_URL?.trim() || null,
    support_ticket_secret: process.env.FACTORPOS_SUPPORT_TICKET_SECRET?.trim() || null,
    // FactorPOS: Email Error Log recipient, from the FACTORPOS_ERROR_LOG_EMAIL repository
    // secret, so the address is not kept in this public repository.
    error_log_email: process.env.FACTORPOS_ERROR_LOG_EMAIL?.trim() || null,
  }),
  'utf8',
);

// Runtime modules resolve the app version from this sibling package manifest.
fs.copyFileSync(
  path.join(__dirname, '../package.json'),
  path.join(__dirname, '../dist/package.json'),
);

const driveClientId = process.env.GOOGLE_DRIVE_CLIENT_ID?.trim();
const driveClientSecret = process.env.GOOGLE_DRIVE_CLIENT_SECRET?.trim();
if (driveClientId && driveClientSecret) {
  fs.writeFileSync(
    path.join(__dirname, '../dist/google-drive-client.json'),
    JSON.stringify({ clientId: driveClientId, clientSecret: driveClientSecret }, null, 2),
    'utf8',
  );
}
