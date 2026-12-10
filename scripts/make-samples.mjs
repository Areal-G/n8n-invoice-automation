// Writes realistic supplier invoice PDFs to samples/ (and a Postmark inbound email that carries one).
// Run: node scripts/make-samples.mjs            (dates relative to today, so the age check stays green)
//      node scripts/make-samples.mjs 2026-12-01 (fixed "today", for reproducible files)
// The tests import renderInvoicePdf() to make one-off invoices for each scenario.
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export const VENDORS = {
  acme: { name: 'Acme Industrial Supply LLC', address: '1200 Commerce Drive, Dayton, OH 45402', taxId: '31-4567890', prefix: 'AIS' },
  packright: { name: 'PackRight Packaging Co.', address: '77 Mill Street, Lowell, MA 01852', taxId: '84-2219034', prefix: 'PR' },
  brightline: { name: 'Brightline Safety Products Inc.', address: '4500 Lakeview Pkwy, Madison, WI 53718', taxId: '46-7781120', prefix: 'BSP' },
  northgate: { name: 'Northgate Electrical Wholesale', address: '19 Foundry Road, Erie, PA 16501', taxId: '27-5530418', prefix: 'NEW' },
  coastal: { name: 'Coastal Janitorial Supply', address: '310 Ocean Ave, Norfolk, VA 23510', taxId: '54-9012876', prefix: 'CJS' },
};

const BILL_TO = 'Northwind Fulfilment Inc., 88 Harbor Road, Portland, ME 04101';

export const isoDate = (d) => d.toISOString().slice(0, 10);
export const addDays = (iso, n) => isoDate(new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000));
const cents = (n) => Math.round(n * 100);
const fmt = (n) => (n < 0 ? '-' : '') + Math.abs(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');

// Fills in amounts the way a supplier's billing system would. `override` lets a test print wrong numbers.
export function priced(spec) {
  const lines = spec.lines.map((l) => ({ ...l, amount: l.amount ?? cents(l.qty * l.unit) / 100 }));
  const subtotal = spec.override?.subtotal ?? lines.reduce((s, l) => s + cents(l.amount), 0) / 100;
  const tax = spec.override?.tax ?? cents(subtotal * (spec.taxRate ?? 0)) / 100;
  const total = spec.override?.total ?? cents(subtotal + tax) / 100;
  return { ...spec, lines, subtotal, tax, total };
}

// One-page US Letter invoice. Header fields are label/value pairs; the item table is set in Courier so each
// row is one line of text in the PDF's text layer (that is what "Extract From File" hands to the model).
export async function renderInvoicePdf(input) {
  const inv = priced(input);
  const v = inv.vendor;
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle(`Invoice ${inv.number}`);
  doc.setProducer('sample generator');
  const page = doc.addPage([612, 792]);
  const helv = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const grey = rgb(0.35, 0.35, 0.35);
  let y = 740;
  const line = (text, { font = helv, size = 10, x = 50, color = rgb(0, 0, 0), gap = 15 } = {}) => {
    page.drawText(text, { x, y, size, font, color });
    y -= gap;
  };
  const pair = (label, value) => {
    page.drawText(label, { x: 50, y, size: 10, font: bold });
    page.drawText(String(value), { x: 150, y, size: 10, font: helv });
    y -= 15;
  };

  line(v.name, { font: bold, size: 16, gap: 18 });
  line(v.address, { color: grey });
  line(`Tax ID: ${v.taxId}`, { color: grey, gap: 30 });
  line('INVOICE', { font: bold, size: 20, gap: 28 });
  pair('Invoice number:', inv.number);
  pair('Invoice date:', inv.issueDate);
  pair('Due date:', inv.dueDate);
  pair('Currency:', inv.currency);
  pair('Bill to:', BILL_TO);
  if (inv.po) pair('PO number:', inv.po);
  y -= 15;

  const row = (sku, desc, qty, unit, amount) =>
    `${sku.padEnd(15)}${desc.slice(0, 40).padEnd(42)}${qty.padStart(6)}${unit.padStart(12)}${amount.padStart(12)}`;
  page.drawRectangle({ x: 45, y: y - 4, width: 530, height: 16, color: rgb(0.92, 0.92, 0.92) });
  line(row('SKU', 'Description', 'Qty', 'Unit price', 'Amount'), { font: mono, size: 7.6, gap: 16 });
  for (const l of inv.lines) {
    line(row(l.sku || '-', l.description, String(l.qty), l.unit.toFixed(2), fmt(l.amount)), { font: mono, size: 7.6, gap: 13 });
  }
  y -= 12;
  const totalsX = 380;
  line(`Subtotal: ${fmt(inv.subtotal)}`, { x: totalsX });
  line(`Sales tax (${((inv.taxRate ?? 0) * 100).toFixed(2)}%): ${fmt(inv.tax)}`, { x: totalsX });
  line(`Total due (${inv.currency}): ${fmt(inv.total)}`, { x: totalsX, font: bold, size: 11, gap: 30 });
  line('Payment terms: Net 30. Please quote the invoice number with your payment.', { color: grey });
  for (const note of inv.notes || []) line(note, { color: grey });

  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

// The demo set: one clean invoice and one for each reason a person has to look.
export function sampleInvoices(today = isoDate(new Date())) {
  const issued = addDays(today, -3);
  const due = addDays(issued, 30);
  const base = { issueDate: issued, dueDate: due, currency: 'USD', taxRate: 0.0725 };
  const acmeLines = [
    { sku: 'BRG-6204-2RS', description: 'Ball bearing 6204-2RS sealed', qty: 40, unit: 3.85 },
    { sku: 'BLT-M8X30-SS', description: 'Hex bolt M8x30 A2 stainless (100)', qty: 6, unit: 18.9 },
    { sku: 'NUT-M8-SS', description: 'Hex nut M8 A2 stainless (100)', qty: 6, unit: 6.75 },
    { sku: 'CUT-FLD-5L', description: 'Cutting fluid semi-synthetic 5L', qty: 4, unit: 38.0 },
    { sku: 'LUB-SPR-400', description: 'Lubricant spray multi-use 400ml', qty: 24, unit: 6.8 },
  ];
  return [
    {
      file: '01-clean.pdf', expect: 'posted automatically',
      ...base, vendor: VENDORS.acme, number: 'AIS-26-10482', po: 'PO-7731', lines: acmeLines,
    },
    {
      file: '02-math-error.pdf', expect: 'approval: subtotal does not match the lines',
      ...base, vendor: VENDORS.packright, number: 'PR-118204', taxRate: 0.0625,
      lines: [
        { sku: 'BOX-RSC-12', description: 'RSC shipping box 12x10x8 (25)', qty: 20, unit: 21.5 },
        { sku: 'TAP-PKG-48', description: 'Clear packing tape 48mm x 66m', qty: 72, unit: 2.1 },
        { sku: 'MLR-POLY-1013', description: 'Poly mailers 10x13 (100)', qty: 10, unit: 14.9 },
      ],
      override: { subtotal: 760.2, tax: 47.51, total: 807.71 },
    },
    {
      file: '03-unknown-sku.pdf', expect: 'approval: one line matches no catalog item',
      ...base, vendor: VENDORS.brightline, number: 'BSP-2026-0907', taxRate: 0.055,
      lines: [
        { sku: 'GLV-NIT-L', description: 'Nitrile gloves, large, 100/box', qty: 30, unit: 11.5 },
        { sku: null, description: 'Safety spectacles clear antifog', qty: 50, unit: 3.25 },
        { sku: 'BSP-RESP-N95', description: 'N95 respirator mask, 20/box', qty: 12, unit: 18.4 },
      ],
    },
    {
      file: '04-duplicate-number.pdf', expect: 'approval: same vendor and invoice number as 01 (send 01 first)',
      ...base, vendor: VENDORS.acme, number: 'AIS-26-10482', po: 'PO-7731', lines: acmeLines,
      notes: ['REMINDER COPY: this invoice was sent before.'],
    },
    {
      file: '05-over-limit.pdf', expect: 'approval: total above the auto-approve limit',
      ...base, vendor: VENDORS.northgate, number: 'NEW-55120', taxRate: 0.06,
      lines: [
        { sku: 'CBL-THHN-12', description: 'THHN wire 12 AWG copper 500ft', qty: 60, unit: 96.0 },
        { sku: 'LED-PNL-2X4', description: 'LED panel 2x4 50W 4000K', qty: 80, unit: 64.0 },
        { sku: 'BRK-20A-1P', description: 'Breaker 20A 1-pole', qty: 100, unit: 9.85 },
      ],
    },
    {
      file: '06-unknown-vendor.pdf', expect: 'needs review: vendor is not mapped to QuickBooks',
      ...base, vendor: VENDORS.coastal, number: 'CJS-4410', taxRate: 0.053,
      lines: [{ sku: 'CLN-DEG-1G', description: 'Degreaser concentrate 1 gal', qty: 12, unit: 17.2 }],
    },
  ];
}

// The email sample: a clean PackRight invoice attached to a Postmark inbound webhook payload,
// next to a logo image that must be ignored.
export async function postmarkSample(today = isoDate(new Date())) {
  const issued = addDays(today, -2);
  const pdf = await renderInvoicePdf({
    vendor: VENDORS.packright, number: 'PR-118377', issueDate: issued, dueDate: addDays(issued, 30), currency: 'USD', taxRate: 0.0625,
    lines: [
      { sku: 'LBL-4X6-TH', description: 'Thermal labels 4x6 roll of 500', qty: 24, unit: 12.4 },
      { sku: 'WRP-BUB-12', description: 'Bubble wrap 12in x 175ft', qty: 10, unit: 23.6 },
    ],
  });
  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  return {
    From: 'billing@packright.example',
    FromFull: { Email: 'billing@packright.example', Name: 'PackRight Billing' },
    To: 'ap@northwind.example',
    Subject: 'Invoice PR-118377 from PackRight Packaging Co.',
    MessageID: '7f1a2c34-5d6e-4f70-8a9b-0c1d2e3f4a5b',
    TextBody: 'Hello, please find our invoice attached. Kind regards, PackRight Billing',
    Attachments: [
      { Name: 'logo.png', ContentType: 'image/png', ContentLength: png.length, Content: png.toString('base64') },
      { Name: 'PR-118377.pdf', ContentType: 'application/pdf', ContentLength: pdf.length, Content: pdf.toString('base64') },
    ],
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const today = process.argv[2] || isoDate(new Date());
  const dir = join(root, 'samples');
  mkdirSync(dir, { recursive: true });
  for (const s of sampleInvoices(today)) {
    writeFileSync(join(dir, s.file), await renderInvoicePdf(s));
    console.log(`samples/${s.file.padEnd(26)} ${s.expect}`);
  }
  writeFileSync(join(dir, 'postmark-inbound.json'), JSON.stringify(await postmarkSample(today), null, 2) + '\n');
  console.log('samples/postmark-inbound.json   Postmark inbound email with a PDF and a logo (the logo is ignored)');
}
