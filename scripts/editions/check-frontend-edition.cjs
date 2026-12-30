'use strict';
/**
 * Stops packaging when frontend/out was built for another product, so a shop till never
 * gets the Dunch look and Dunch POS never gets the FactorPOS one. Both shop editions share
 * the 'factorpos' build. Used as beforePack in package.json and the Dunch POS config.
 */
const fs = require('node:fs');
const path = require('node:path');

const FILE = path.join(__dirname, '../../frontend/out/edition.json');

function checkFrontendEdition(expected, file = FILE) {
  let built;
  try {
    built = JSON.parse(fs.readFileSync(file, 'utf8')).edition;
  } catch {
    built = 'unknown';
  }
  if (built === expected) return;
  const command =
    expected === 'dunch'
      ? 'FACTORPOS_EDITION=dunch npm run build:frontend'
      : 'npm run build:frontend';
  throw new Error(`frontend/out is the '${built}' build, not '${expected}'. Run: ${command}`);
}

module.exports = async () => checkFrontendEdition('factorpos');
module.exports.dunch = async () => checkFrontendEdition('dunch');
module.exports.checkFrontendEdition = checkFrontendEdition;
