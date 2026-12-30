/**
 * Dunch POS installer (see shared/edition.ts).
 *
 * Same app as the FactorPOS editions, with its own app ID, install folder, data folder
 * (%APPDATA%\Dunch POS) and update feed (the fixed "dunch-pos-updates" release, read
 * with the generic provider), so it never mixes with a FactorPOS till on the same PC.
 * The release workflow does not build it yet.
 *
 * The look is a separate frontend build (dunch/branding), checked before packing. The old
 * WhatsApp QR login is off in Dunch POS (EditionFeatures.floExtras) and its libraries are
 * left out: libsignal is GPL-3.0, which this app must not ship.
 *
 * Usage: FACTORPOS_EDITION=dunch npm run build:frontend && npm run build
 *        npx electron-builder --config scripts/editions/electron-builder-dunch.cjs --win nsis --x64
 */
const base = require('../../package.json').build;
const checkFrontendEdition = require('./check-frontend-edition.cjs');

/** Only the old WhatsApp QR login needs these; nothing else in the app loads them. */
const WHATSAPP_QR_PACKAGES = [
  '@whiskeysockets',
  'libsignal',
  'curve25519-js',
  'whatsapp-rust-bridge',
  'protobufjs',
  '@protobufjs',
  'music-metadata',
  'sharp',
  '@img',
];

const PRODUCT_NAME = 'Dunch POS';
const owner = base.publish.owner;
const repo = base.publish.repo;

module.exports = {
  ...base,
  appId: 'app.dunch.pos',
  productName: PRODUCT_NAME,
  extraMetadata: {
    ...(base.extraMetadata || {}),
    name: 'dunch-pos', // its own folder for downloaded updates, not factorpos-updater
    productName: PRODUCT_NAME,
    factorposEdition: 'dunch',
    // Test installers can be set up without a Dunch store (dunch/pos/server/test-build.ts).
    dunchTestBuild: process.env.DUNCH_TEST_BUILD === '1',
  },
  icon: 'dunch/branding/assets/icon-512.png',
  beforePack: checkFrontendEdition.dunch,
  files: [
    // The shop apps leave dist/dunch out (package.json); this one is what it's for.
    ...base.files.filter((pattern) => pattern !== '!dist/dunch/**'),
    ...WHATSAPP_QR_PACKAGES.map((name) => `!node_modules/${name}/**`),
  ],
  extraResources: [
    { from: 'dunch/branding/assets', to: 'assets' },
    { from: 'LICENSE', to: 'licenses/LICENSE-MIT.txt' },
    { from: 'dunch/LICENSE.md', to: 'licenses/LICENSE-Dunch-POS.md' },
    { from: 'LICENSING.md', to: 'licenses/LICENSING.md' },
    ...base.extraResources.filter((entry) => entry.to !== 'assets'),
  ],
  win: {
    ...base.win,
    target: [{ target: 'nsis', arch: ['x64'] }], // Windows only, no Store package
    icon: 'dunch/branding/assets/icon.ico',
    artifactName: 'dunch-pos-${version}-win-${arch}.${ext}',
  },
  publish: {
    provider: 'generic',
    url: `https://github.com/${owner}/${repo}/releases/download/dunch-pos-updates`,
    channel: 'latest',
  },
};
