/**
 * FactorPOS: Saudi simplified tax invoice bill format ('saudi') and its ZATCA QR,
 * on thermal (ESC/POS text and raster) and browser printing.
 */
const Module = require('module');
const originalLoad = Module._load;
const os = require('os');
Module._load = function (request: string, ...rest: unknown[]) {
  if (request === 'electron')
    return { app: { isPackaged: true, getPath: () => os.tmpdir(), getVersion: () => 'test' } };
  return originalLoad.apply(this, [request, ...rest]);
};

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  formatReceipt,
  escPosToText,
  normalizeReceiptTemplate,
} = require('../main/printers/thermal');
const {
  renderSaudiReceiptLines,
  renderSaudiReceiptViaDocument,
  SAUDI_INVOICE_TITLE_AR,
} = require('../main/printers/document-saudi');
const { capabilitiesForPrinter, resolvePrinterProfile } = require('../main/printers/profiles');
const {
  CORE_BILL_TEMPLATES,
  isAvailableBillTemplate,
} = require('../main/services/print-templates');
const { encodeZatcaQr, decodeZatcaQr } = require('../shared/print/zatca-qr');
const { generateSaudiBillHtml } = require('../frontend/src/lib/printer/saudi-web-print');

function order(): any {
  return {
    order_number: 'ORD-20261124-0001',
    type: 'dine_in',
    created_at: '2026-11-24 04:00:04',
    token_number: 3,
    table: { name: '7' },
    items: [
      { product_name: 'Chicken Mandi', quantity: 2, unit_price: 160, total: 320, addons: [] },
      { product_name: 'مندي لحم', quantity: 1, unit_price: 80, total: 80, addons: [] },
      { product_name: 'Cancelled tea', quantity: 1, unit_price: 5, total: 5, status: 'cancelled' },
    ],
  };
}

function bill(extra: Record<string, unknown> = {}): any {
  return {
    id: 1,
    bill_number: 'INV-20261124-0001',
    subtotal: 400,
    discount_amount: 0,
    tax_amount: 52.17,
    service_charge: 0,
    delivery_charge: 0,
    total: 400,
    round_off: 0,
    paid_at: '2026-11-24 04:00:04',
    payment_details: JSON.stringify([{ method: 'cash', amount: 400 }]),
    ...extra,
  };
}

function business(extra: Record<string, unknown> = {}): any {
  return {
    name: 'nihal cafe',
    address: 'King Fahd Rd, Riyadh',
    phone: '0500000000',
    taxRegistrationNumber: '300000000000003',
    country: 'SA',
    currency: 'SAR',
    timezone: 'Asia/Riyadh',
    show_table_number: true,
    footer_note: 'Thank you',
    ...extra,
  };
}

const EXPECTED_QR = encodeZatcaQr({
  sellerName: 'nihal cafe',
  vatNumber: '300000000000003',
  timestamp: '2026-11-24T04:00:04Z',
  totalWithVat: '400.00',
  vatTotal: '52.17',
});

test('saudi is a core bill template', () => {
  assert.ok(CORE_BILL_TEMPLATES.includes('saudi'));
  assert.equal(normalizeReceiptTemplate('saudi'), 'saudi');
  assert.ok(isAvailableBillTemplate(JSON.stringify({ source: 'core', id: 'saudi' })));
});

test('thermal text output carries the ZATCA invoice fields and totals', () => {
  const data: Buffer = formatReceipt(order(), bill(), business(), 'saudi', 48);
  const text = escPosToText(data);
  for (const expected of [
    'nihal cafe',
    'VAT No: 300000000000003',
    'SIMPLIFIED TAX INVOICE',
    'INV-20261124-0001',
    '24/11/2026 07:00:04',
    'Chicken Mandi',
    'Total excl. VAT',
    '347.83',
    'VAT 15%',
    '52.17',
    'SAR 400.00',
  ]) {
    assert.ok(text.includes(expected), `bill shows ${expected}`);
  }
  assert.ok(text.includes('NOT A TAX INVOICE'), 'preview banner until FactorPOS signs invoices');
  assert.ok(!text.includes('Cancelled tea'), 'cancelled items are left off');
  assert.ok(!text.includes('TOKEN'), 'the Saudi invoice has no day token');
  assert.ok(!/Powered by/i.test(text), 'no branding footer');
  // Native ESC/POS QR (GS ( k) carrying the exact ZATCA TLV payload.
  const qrStore = Buffer.concat([Buffer.from([0x31, 0x50, 0x30]), Buffer.from(EXPECTED_QR)]);
  assert.ok(data.includes(Buffer.from([0x1d, 0x28, 0x6b])), 'QR command present');
  assert.ok(data.includes(qrStore), 'QR stores the ZATCA payload');
  const tags = decodeZatcaQr(EXPECTED_QR);
  assert.equal(tags.get(4), '400.00');
  assert.equal(tags.get(5), '52.17');
});

test('text-only printers skip the fixed Arabic labels instead of printing ????', () => {
  const { lines } = renderSaudiReceiptLines(order(), bill(), business(), {
    columns: 48,
    isReprint: false,
    useUnicode: false,
    arabicShaping: false,
    cutMode: 'full',
  });
  assert.ok(!lines.some((line: string) => line.includes(SAUDI_INVOICE_TITLE_AR)));
  assert.ok(
    lines.some((line: string) => line.includes('مندي لحم')),
    'shop data still prints',
  );
});

test('raster printers draw the Arabic title and labels as raster groups', () => {
  const capabilities = capabilitiesForPrinter(
    resolvePrinterProfile({ profile_id: 'generic-escpos-80' }),
    '80mm',
  );
  const result = renderSaudiReceiptViaDocument(order(), bill(), business(), {
    columns: 48,
    isReprint: false,
    useUnicode: false,
    arabicShaping: false,
    cutMode: 'full',
    capabilities,
  });
  const titleIndex = result.lines.findIndex((line: string) =>
    line.includes(SAUDI_INVOICE_TITLE_AR),
  );
  assert.ok(titleIndex > 0, 'Arabic title is in the raster lines');
  assert.ok(
    result.rasterGroups.some(
      (group: any) => group.lineIndex === titleIndex && group.lineCount === 1,
    ),
    'Arabic title is a raster group',
  );
  assert.equal(result.qrPayload, EXPECTED_QR);
  assert.ok(!escPosToText(result.data).includes('?????'), 'native fallback has no ???? runs');
});

test('Arabic-shaping printers print the Arabic title as text', () => {
  const capabilities = capabilitiesForPrinter(
    resolvePrinterProfile({ profile_id: 'escpos-impact-76' }),
    '76mm',
    true,
  );
  const { lines } = renderSaudiReceiptLines(order(), bill(), business(), {
    columns: 42,
    isReprint: false,
    useUnicode: false,
    arabicShaping: true,
    cutMode: 'full',
    capabilities,
  });
  assert.ok(lines.some((line: string) => line.includes(SAUDI_INVOICE_TITLE_AR)));
});

test('round-off is shown apart from the VAT-inclusive total', () => {
  const text = escPosToText(
    formatReceipt(order(), bill({ total: 400.05, round_off: 0.05 }), business(), 'saudi', 48),
  );
  assert.ok(text.includes('SAR 400.00'), 'total incl. VAT stays 400.00');
  assert.ok(text.includes('Round-off'));
  assert.ok(text.includes('SAR 400.05'), 'amount payable includes the round-off');
});

test('without a VAT number the bill says so and prints no QR', () => {
  const data: Buffer = formatReceipt(
    order(),
    bill(),
    business({ taxRegistrationNumber: '' }),
    'saudi',
    48,
  );
  assert.ok(!data.includes(Buffer.from([0x1d, 0x28, 0x6b])));
  assert.ok(escPosToText(data).includes('Add the VAT number in Settings'));
});

test('58 mm bills drop the unit price column but keep totals', () => {
  const text = escPosToText(formatReceipt(order(), bill(), business(), 'saudi', 32));
  assert.ok(text.includes('Chicken Mandi'));
  assert.ok(text.includes('SAR 400.00'));
  assert.ok(!text.includes('Price'));
});

test('browser bill: Arabic total labels get their own full-width line (no wrap on 58 mm)', () => {
  const html: string = generateSaudiBillHtml(
    {
      ...bill(),
      payment_details: [{ method: 'cash', amount: 400, timestamp: '' }],
      order: order(),
    },
    {
      paperSize: 'thermal58',
      businessName: 'nihal cafe',
      vatNumber: '300000000000003',
      qrDataUrl: null,
    },
  );
  for (const label of ['الإجمالي غير شامل الضريبة', 'الإجمالي شامل الضريبة']) {
    assert.ok(
      html.includes(`<td colspan="2"><div class="ar" dir="rtl">${label}</div></td>`),
      `${label} spans the bill width`,
    );
  }
  assert.ok(
    html.includes('<tr class="grand"><td>Total incl. VAT</td>'),
    'English label beside the amount',
  );
});

test('browser bill shows both titles, VAT split and the QR image', () => {
  const html: string = generateSaudiBillHtml(
    {
      ...bill(),
      payment_details: [{ method: 'cash', amount: 400, timestamp: '' }],
      order: order(),
    },
    {
      paperSize: 'thermal80',
      businessName: 'nihal cafe',
      vatNumber: '300000000000003',
      timezone: 'Asia/Riyadh',
      qrDataUrl: 'data:image/png;base64,AAAA',
    },
  );
  for (const expected of [
    'فاتورة ضريبية مبسطة',
    'SIMPLIFIED TAX INVOICE',
    '300000000000003',
    '24/11/2026 07:00:04',
    '347.83',
    'VAT 15%',
    'SAR 400.00',
    'data:image/png;base64,AAAA',
    'NOT A TAX INVOICE',
    'ليست فاتورة ضريبية',
  ]) {
    assert.ok(html.includes(expected), `browser bill shows ${expected}`);
  }
  assert.ok(!html.includes('Cancelled tea'));
  assert.ok(!html.includes('<script'), 'no script in the print page');
  const escaped: string = generateSaudiBillHtml(
    {
      ...bill(),
      payment_details: [],
      order: {
        ...order(),
        items: [{ product_name: '<b>x</b>', quantity: 1, unit_price: 1, total: 1 }],
      },
    },
    { qrDataUrl: null },
  );
  assert.ok(escaped.includes('&lt;b&gt;x&lt;/b&gt;'), 'item names are escaped');
  assert.ok(escaped.includes('Add the VAT number in Settings'));
});

// ─── Signed ZATCA invoice behind the bill (Saudi format only) ───

const { saudiQrModuleSize } = require('../main/printers/document-saudi');
const { zatcaReceiptBanner } = require('../shared/print/zatca-qr');

// A 9-tag QR is far longer than the preview one; the content here only needs the size.
const SIGNED_QR = Buffer.from('signed-zatca-qr-'.repeat(33)).toString('base64');
const signed = (environment: 'simulation' | 'production') => ({
  qrPayload: SIGNED_QR,
  environment,
  issueDate: '2026-11-24',
  issueTime: '07:00:09',
});

const qrModuleByte = (data: Buffer) => {
  const at = data.indexOf(Buffer.from([0x1d, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43]));
  return data[at + 7];
};

test('a signed simulation invoice prints its own QR, issue time and a simulation banner', () => {
  const result = renderSaudiReceiptViaDocument(order(), bill(), business(), {
    columns: 48,
    isReprint: false,
    useUnicode: false,
    arabicShaping: false,
    cutMode: 'partial',
    zatcaSigned: signed('simulation'),
  });
  const text = escPosToText(result.data);
  assert.equal(result.qrPayload, SIGNED_QR, 'the signed QR is printed');
  assert.ok(result.data.includes(Buffer.from(SIGNED_QR)), 'QR bytes carry the signed payload');
  assert.ok(!result.data.includes(Buffer.from(EXPECTED_QR)), 'not the preview QR');
  assert.ok(text.includes('SIMULATION - NOT A TAX INVOICE'), 'simulation banner');
  assert.ok(!text.includes('PREVIEW'), 'no preview banner');
  assert.ok(text.includes('24/11/2026 07:00:09'), "the signed invoice's issue time");
  assert.ok(!text.includes('24/11/2026 07:00:04'), 'not the payment time');
});

test('a production-signed invoice prints no banner', () => {
  const { lines } = renderSaudiReceiptLines(order(), bill(), business(), {
    columns: 48,
    isReprint: false,
    useUnicode: false,
    arabicShaping: false,
    cutMode: 'partial',
    zatcaSigned: signed('production'),
  });
  assert.ok(!lines.join('\n').includes('NOT A TAX INVOICE'));
  assert.equal(zatcaReceiptBanner(null)?.en, 'NOT A TAX INVOICE - PREVIEW');
  assert.equal(zatcaReceiptBanner(signed('simulation'))?.en, 'SIMULATION - NOT A TAX INVOICE');
});

test('the QR shrinks only when it would not fit the paper', () => {
  const preview = formatReceipt(order(), bill(), business(), 'saudi', 32);
  assert.equal(qrModuleByte(preview), 6, 'preview QR keeps module size 6 on 58 mm');
  const narrow = renderSaudiReceiptViaDocument(order(), bill(), business(), {
    columns: 32,
    isReprint: false,
    useUnicode: false,
    arabicShaping: false,
    cutMode: 'partial',
    zatcaSigned: signed('simulation'),
  });
  const module = qrModuleByte(narrow.data);
  assert.ok(module >= 3 && module < 6, `signed QR fits 58 mm (module ${module})`);
  assert.equal(saudiQrModuleSize(EXPECTED_QR.length, 576), 6);
  assert.ok(saudiQrModuleSize(SIGNED_QR.length, 384) * (17 + 4 * 18 + 8) <= 384);
});

// ─── Per-printer "Print QR as image" (printers.qr_image) ───

const QRCode = require('qrcode');
const { saudiQrImageEscPos } = require('../main/printers/document-saudi');
const { printerQrImage, withQrImage } = require('../main/printers/profiles');

const QR_COMMAND = Buffer.from([0x1d, 0x28, 0x6b]);
const GS_V_0 = Buffer.from([0x1d, 0x76, 0x30]);

/** Reassembles the GS v 0 bands into rows of 0/1 pixels. */
function decodeGsV0(data: Buffer): { width: number; rows: number[][]; bands: number } {
  const rows: number[][] = [];
  let width = 0;
  let bands = 0;
  for (let at = data.indexOf(GS_V_0); at !== -1; at = data.indexOf(GS_V_0, at + 8)) {
    const widthBytes = data[at + 4] | (data[at + 5] << 8);
    const height = data[at + 6] | (data[at + 7] << 8);
    width = widthBytes * 8;
    bands += 1;
    for (let y = 0; y < height; y += 1) {
      const row: number[] = [];
      for (let x = 0; x < width; x += 1) {
        const byte = data[at + 8 + y * widthBytes + (x >> 3)];
        row.push(byte & (0x80 >> (x % 8)) ? 1 : 0);
      }
      rows.push(row);
    }
    at += 8 + widthBytes * height - 8;
  }
  return { width, rows, bands };
}

test('the image QR is the same QR code, centred and split into bands', () => {
  const data: Buffer = saudiQrImageEscPos(SIGNED_QR, 576, 200);
  assert.ok(!data.includes(QR_COMMAND), "never the printer's own QR command");
  const { width, rows, bands } = decodeGsV0(data);
  const matrix = QRCode.create(SIGNED_QR, { errorCorrectionLevel: 'M' }).modules;
  const moduleSize = Math.floor(576 / (matrix.size + 8));
  assert.equal(width, 576, 'full paper width');
  assert.equal(rows.length, (matrix.size + 8) * moduleSize, 'QR plus a 4-module quiet zone');
  assert.ok(bands > 1 && rows.length <= bands * 200, 'no band is taller than the printer allows');
  const left = Math.floor((576 - matrix.size * moduleSize) / 2);
  const top = 4 * moduleSize;
  for (let r = 0; r < matrix.size; r += 1) {
    for (let c = 0; c < matrix.size; c += 1) {
      const y = top + r * moduleSize + Math.floor(moduleSize / 2);
      const x = left + c * moduleSize + Math.floor(moduleSize / 2);
      assert.equal(rows[y][x], matrix.get(r, c) ? 1 : 0, `module ${r},${c}`);
    }
  }
  assert.ok(
    rows.slice(0, top).every((row) => row.every((dot) => dot === 0)),
    'quiet zone',
  );
});

test('the image QR fits 58 mm paper', () => {
  const { width, rows } = decodeGsV0(saudiQrImageEscPos(SIGNED_QR, 384, 200));
  assert.equal(width, 384);
  const used = rows.flatMap((row) => row.map((dot, x) => (dot ? x : -1))).filter((x) => x >= 0);
  assert.ok(Math.min(...used) > 0 && Math.max(...used) < 383, 'the QR stays inside the paper');
});

test('Print QR as image: the Saudi bill sends the QR as a picture; off keeps the QR command', () => {
  const capabilities = capabilitiesForPrinter(
    resolvePrinterProfile({ profile_id: 'generic-escpos-80' }),
    '80mm',
  );
  const opts = (caps: unknown) => ({
    columns: 48,
    isReprint: false,
    useUnicode: false,
    arabicShaping: false,
    cutMode: 'partial' as const,
    capabilities: caps,
    zatcaSigned: signed('production'),
  });
  const native = renderSaudiReceiptViaDocument(order(), bill(), business(), opts(capabilities));
  assert.ok(native.data.includes(QR_COMMAND), 'default: the printer draws the QR');
  assert.ok(!native.data.includes(GS_V_0), 'default: no QR picture');

  const image = renderSaudiReceiptViaDocument(
    order(),
    bill(),
    business(),
    opts(withQrImage(capabilities, true)),
  );
  assert.ok(!image.data.includes(QR_COMMAND), 'image: no QR command');
  assert.ok(image.data.includes(GS_V_0), 'image: the QR is a picture');
  assert.equal(image.qrPayload, SIGNED_QR, 'same signed QR');
  assert.ok(escPosToText(image.data).includes('TOTAL'), 'the rest of the bill is unchanged');

  assert.equal(withQrImage(capabilities, false), capabilities);
  assert.equal(printerQrImage({ qr_image: 1 }), true);
  assert.equal(printerQrImage({ qr_image: 0 }), false);
  assert.equal(printerQrImage(null), false);
});

const webBill = () =>
  bill({ order: order(), payment_details: [{ method: 'cash', amount: 400, timestamp: '' }] });

test('browser bill: signed invoice shows its issue time and the simulation banner', () => {
  const html: string = generateSaudiBillHtml(webBill(), {
    businessName: 'nihal cafe',
    vatNumber: '300000000000003',
    timezone: 'Asia/Riyadh',
    qrDataUrl: 'data:image/png;base64,AAAA',
    signed: signed('simulation'),
  });
  assert.ok(html.includes('SIMULATION - NOT A TAX INVOICE'));
  assert.ok(!html.includes('PREVIEW'));
  assert.ok(html.includes('24/11/2026 07:00:09'));
  const unsigned: string = generateSaudiBillHtml(webBill(), {
    businessName: 'nihal cafe',
    vatNumber: '300000000000003',
    timezone: 'Asia/Riyadh',
    qrDataUrl: 'data:image/png;base64,AAAA',
  });
  assert.ok(unsigned.includes('NOT A TAX INVOICE - PREVIEW'), 'unsigned bills keep the preview');
});

test('classic and compact bills never look up or print ZATCA signing data', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..');
  const users = [
    'main/printers/thermal.ts',
    'main/printers/document-compact.ts',
    'frontend/src/lib/printer/web-print.ts',
    'shared/print/document.ts',
  ].filter((file) =>
    /signedReceiptForBill|zatcaReceiptBanner|signedIssueText/.test(
      fs.readFileSync(path.join(root, file), 'utf8'),
    ),
  );
  assert.deepEqual(users, [], 'only the Saudi renderers read the signed invoice');
  const classic = escPosToText(formatReceipt(order(), bill(), business(), 'classic', 48));
  const compact = escPosToText(formatReceipt(order(), bill(), business(), 'compact', 48));
  for (const text of [classic, compact]) {
    assert.ok(!text.includes('NOT A TAX INVOICE'), 'no ZATCA banner on other formats');
    assert.ok(!text.includes('SIMULATION'), 'no simulation banner on other formats');
  }
});

// ── FactorPOS: order type and delivery details (printed text only) ─────────────
const {
  saudiOrderTypeLabel,
  saudiDeliveryDetails,
  printablePhone,
} = require('../shared/print/saudi-order-type');
const { shouldShowCustomerNumber } = require('../shared/print/document');

function deliveryOrder(extra: Record<string, unknown> = {}): any {
  return {
    ...order(),
    type: 'delivery',
    table: null,
    delivery_address: 'Al Khalidiyah, near Al Rajhi Bank',
    customer: { name: 'Ahmed', phone: '0550000001', country_code: '+966', address: 'Old saved' },
    ...extra,
  };
}

test('the invoice names the order type in bold, in English and Arabic', () => {
  const text = escPosToText(formatReceipt(order(), bill(), business(), 'saudi', 48));
  assert.ok(text.includes('Dine in'), 'dine-in bills say so');
  const { lines } = renderSaudiReceiptLines(
    { ...order(), type: 'takeaway', table: null },
    bill(),
    business(),
    { columns: 48, isReprint: false, useUnicode: true, arabicShaping: true, cutMode: 'full' },
  );
  const typeLine = lines.find((line: string) => line.includes('Takeaway'));
  assert.ok(typeLine, 'takeaway line printed');
  assert.ok(typeLine.includes('سفري'), 'with the Arabic word where Arabic prints');
  assert.ok(typeLine.includes('{BOLD}') && typeLine.includes('{DOUBLE_HEIGHT}'), 'in bold');
  const orderNoIndex = lines.findIndex((line: string) => line.includes('Order No:'));
  assert.equal(lines.indexOf(typeLine), orderNoIndex + 1, 'right under Order No');

  const plain = renderSaudiReceiptLines({ ...order(), type: 'delivery' }, bill(), business(), {
    columns: 48,
    isReprint: false,
    useUnicode: false,
    arabicShaping: false,
    cutMode: 'full',
  }).lines.find((line: string) => line.includes('Delivery'));
  assert.ok(plain && !plain.includes('توصيل'), 'English only where Arabic cannot print');

  assert.deepEqual(saudiOrderTypeLabel('dine_in'), { en: 'Dine in', ar: 'محلي' });
  assert.deepEqual(saudiOrderTypeLabel('delivery'), { en: 'Delivery', ar: 'توصيل' });
  assert.equal(saudiOrderTypeLabel('something-else'), null);
});

test('a delivery invoice prints who and where it goes: bold heading, plain lines', () => {
  for (const columns of [32, 48]) {
    const { lines } = renderSaudiReceiptLines(
      deliveryOrder(),
      bill(),
      business({ customer_name: 'Ahmed', customer_phone: '+966 0550000001' }),
      { columns, isReprint: false, useUnicode: true, arabicShaping: true, cutMode: 'full' },
    );
    const width = columns === 32 ? '58 mm' : '80 mm';
    const heading = lines.find((line: string) => line.includes('DELIVER TO'));
    assert.ok(heading?.includes('{BOLD}'), `${width}: the heading stays bold`);
    assert.ok(lines.includes('Customer: Ahmed'), `${width}: customer line, plain`);
    assert.ok(lines.includes('Phone: 055 000 0001'), `${width}: phone on its own line, 3-3-4`);
    const start = lines.indexOf(heading);
    const block = lines.slice(start + 1, lines.indexOf('-'.repeat(columns), start));
    assert.ok(block.length >= 3, `${width}: customer, phone and address printed`);
    for (const line of block) {
      assert.ok(!/\{(BOLD|DOUBLE_HEIGHT|DOUBLE_WIDTH)\}/.test(line), `${width}: not bold: ${line}`);
      assert.ok(line.length <= columns, `${width}: fits the paper: ${line}`);
    }
    assert.ok(
      block.join(' ').includes('Address: Al Khalidiyah, near'),
      `${width}: the order's own address wins over the saved one`,
    );
  }

  const hidden = renderSaudiReceiptLines(
    deliveryOrder(),
    bill(),
    business({ customer_name: 'Ahmed', customer_phone: '+966 05', show_customer_phone: false }),
    { columns: 48, isReprint: false, useUnicode: true, arabicShaping: true, cutMode: 'full' },
  ).lines.join('\n');
  assert.ok(!hidden.includes('Phone:'), 'the phone setting is respected');

  const dineIn = renderSaudiReceiptLines(
    order(),
    bill(),
    business({ customer_name: 'Ahmed', customer_phone: '+966 05' }),
    { columns: 48, isReprint: false, useUnicode: true, arabicShaping: true, cutMode: 'full' },
  ).lines.join('\n');
  assert.ok(!dineIn.includes('DELIVER TO') && !dineIn.includes('Phone:'), 'dine-in unchanged');
  assert.ok(dineIn.includes('Customer:'), 'dine-in keeps its customer line');
});

test('the delivery phone prints grouped 3-3-4 (print only)', () => {
  assert.equal(printablePhone('+966568681423'), '056 868 1423', 'Saudi E.164');
  assert.equal(printablePhone('+966 0568681423'), '056 868 1423', 'country code + local');
  assert.equal(printablePhone('966568681423'), '056 868 1423', 'without the +');
  assert.equal(printablePhone('00966568681423'), '056 868 1423', '00 prefix');
  assert.equal(printablePhone('0568681423'), '056 868 1423', 'local 05');
  assert.equal(printablePhone('056-868-1423'), '056 868 1423', 'dashes');
  assert.equal(printablePhone('+971501234567'), '+971501234567', 'non-Saudi kept as stored');
  assert.equal(printablePhone('+91  98470 12345'), '+91 98470 12345', 'spacing tidied');
  assert.equal(printablePhone('+966 13 581 2345'), '+966 13 581 2345', 'Saudi landline as stored');
  assert.equal(printablePhone('Ahmed 0568681423'), 'Ahmed 0568681423', 'not a number: as stored');
  assert.equal(printablePhone(''), '', 'empty');
  assert.equal(printablePhone(null), '', 'missing');
});

test('delivery orders show the phone when the delivery setting is on', () => {
  const rule = (showOnReceipts: boolean, alwaysForDeliveryOrders: boolean, orderType: string) =>
    shouldShowCustomerNumber({ showOnReceipts, alwaysForDeliveryOrders, orderType });
  assert.equal(rule(false, true, 'delivery'), true, 'delivery: shown even if receipts hide it');
  assert.equal(rule(false, true, 'takeaway'), false, 'other orders follow the receipt setting');
  assert.equal(rule(false, false, 'delivery'), false, 'both off: hidden');
  assert.equal(rule(true, false, 'dine_in'), true, 'receipt setting on: shown');
});

test('delivery details fall back to the saved address and skip empty blocks', () => {
  assert.deepEqual(
    saudiDeliveryDetails(deliveryOrder({ delivery_address: '' }), { name: 'A', phone: '' }),
    { name: 'A', phone: '', address: 'Old saved' },
  );
  assert.equal(
    saudiDeliveryDetails(deliveryOrder({ delivery_address: '', customer: null }), {}),
    null,
  );
  assert.equal(saudiDeliveryDetails(order(), { name: 'A' }), null);
});

test('browser invoice shows the order type and the delivery block', () => {
  const html: string = generateSaudiBillHtml(
    {
      ...bill(),
      payment_details: [{ method: 'cash', amount: 400, timestamp: '' }],
      order: deliveryOrder(),
    },
    {
      paperSize: 'thermal80',
      businessName: 'nihal cafe',
      vatNumber: '300000000000003',
      timezone: 'Asia/Riyadh',
      qrDataUrl: null,
    },
  );
  assert.ok(html.includes('data-testid="saudi-order-type"'));
  assert.ok(html.includes('Delivery / <span dir="rtl">توصيل</span>'));
  assert.ok(html.includes('data-testid="saudi-deliver-to"'));
  assert.ok(html.includes('Ahmed'));
  assert.ok(html.includes('Phone: <span dir="ltr">055 000 0001</span>'), 'grouped phone');
  assert.ok(/\.deliver-to \{[^}]*font-weight: 400/.test(html), 'detail lines in normal weight');
  assert.ok(html.includes('<div class="center heading">DELIVER TO'), 'heading stays bold');
  assert.ok(html.includes('Al Khalidiyah, near Al Rajhi Bank'));

  const noPhone: string = generateSaudiBillHtml(
    { ...bill(), payment_details: [], order: deliveryOrder() },
    {
      qrDataUrl: null,
      showCustomerPhone: false,
      deliveryShowCustomerPhoneAlways: false,
    },
  );
  assert.ok(!noPhone.includes('055 000 0001'), 'phone hidden when both phone settings are off');
  const deliveryOnly: string = generateSaudiBillHtml(
    { ...bill(), payment_details: [], order: deliveryOrder() },
    { qrDataUrl: null, showCustomerPhone: false },
  );
  assert.ok(deliveryOnly.includes('055 000 0001'), 'delivery setting on by default: shown');
});
