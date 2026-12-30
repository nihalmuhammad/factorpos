// SPDX-FileCopyrightText: 2026 Factor Spaces LLC
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
'use strict';
/**
 * Draws the Dunch POS icons from logo.svg into assets/ (installer, window and tray) and
 * public/ (web pages). Run it after changing logo.svg: node dunch/branding/render.cjs
 * Needs Playwright's Chromium.
 */
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const svg = fs.readFileSync(path.join(__dirname, 'logo.svg'), 'utf8');
const ICO_SIZES = [256, 128, 96, 64, 48, 32, 16];

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const png = async (size) => {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(
      `<style>*{margin:0}svg{display:block;width:${size}px;height:${size}px}</style>${svg}`,
    );
    return page.screenshot({ omitBackground: true });
  };
  const write = async (file, size) => fs.writeFileSync(path.join(__dirname, file), await png(size));

  await write('assets/icon.png', 1024);
  await write('assets/icon-512.png', 512);
  await write('public/icon-512.png', 512);
  await write('public/icon-192.png', 192);
  await write('public/apple-touch-icon.png', 180);
  await write('public/favicon-32x32.png', 32);
  await write('public/favicon-16x16.png', 16);
  fs.copyFileSync(path.join(__dirname, 'logo.svg'), path.join(__dirname, 'public/logo.svg'));

  // An .ico file is a small directory followed by the PNG images.
  const images = [];
  for (const size of ICO_SIZES) images.push(await png(size));
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((image, i) => {
    const at = 6 + 16 * i;
    header.writeUInt8(ICO_SIZES[i] % 256, at);
    header.writeUInt8(ICO_SIZES[i] % 256, at + 1);
    header.writeUInt16LE(1, at + 4);
    header.writeUInt16LE(32, at + 6);
    header.writeUInt32LE(image.length, at + 8);
    header.writeUInt32LE(offset, at + 12);
    offset += image.length;
  });
  fs.writeFileSync(path.join(__dirname, 'assets/icon.ico'), Buffer.concat([header, ...images]));
  await browser.close();
})();
