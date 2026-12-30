/**
 * Dunch POS installer (see shared/edition.ts).
 *
 * Same app as the FactorPOS editions, with its own app ID, install folder, data folder
 * (%APPDATA%\Dunch POS) and update feed (the fixed "dunch-pos-updates" release, read
 * with the generic provider), so it never mixes with a FactorPOS till on the same PC.
 * The release workflow does not build it yet.
 *
 * Usage: npx electron-builder --config scripts/editions/electron-builder-dunch.cjs --win nsis --x64
 */
const base = require('../../package.json').build;

const PRODUCT_NAME = 'Dunch POS';
const owner = base.publish.owner;
const repo = base.publish.repo;

module.exports = {
  ...base,
  appId: 'app.dunch.pos',
  productName: PRODUCT_NAME,
  extraMetadata: {
    ...(base.extraMetadata || {}),
    productName: PRODUCT_NAME,
    factorposEdition: 'dunch',
  },
  win: {
    ...base.win,
    artifactName: 'dunch-pos-${version}-win-${arch}.${ext}',
  },
  appx: {
    ...base.appx,
    applicationId: 'DunchPOS',
    identityName: 'Dunch.DunchPOS',
    displayName: PRODUCT_NAME,
  },
  publish: {
    provider: 'generic',
    url: `https://github.com/${owner}/${repo}/releases/download/dunch-pos-updates`,
    channel: 'latest',
  },
};
