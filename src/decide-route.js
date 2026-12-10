// n8n Code node "Decide route" (run once for all items).
// The model only transcribed the invoice. This code decides, with rules an accountant can read:
//   manual   -> cannot be posted at all: unreadable, a required field missing, or the vendor is not mapped
//   approval -> could be posted, but something needs a person: arithmetic, dates, currency, duplicate number,
//               unmatched SKU, price far from the catalog, or a total above the auto-approve limit
//   auto     -> every check passed and the total is under the limit: post the bill now
// Money is compared in integer cents, with one cent of tolerance for the supplier's rounding.
const config = $('Config').first().json;
const parsed = $('Parse extraction').first().json;
const lookup = $input.first().json;
const lines = $('Match SKUs').all().map((i) => i.json).filter((l) => l.line_no != null)
  .sort((a, b) => a.line_no - b.line_no);

const cents = (n) => Math.round(Number(n) * 100);
const money = (c) => (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const n = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
const DAY = 86400000;
const today = config.today || new Date().toISOString().slice(0, 10);
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const allowed = String(config.allowedCurrencies || 'USD').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
const label = (l) => `line ${l.line_no} (${[l.sku, l.description].filter(Boolean).join(' ').slice(0, 60)})`;

const issues = [];
const add = (severity, code, message) => issues.push({ severity, code, message });
const e = parsed.extraction;

if (!e) {
  add('manual', 'unreadable', `The invoice could not be read: ${parsed.problem || 'no result'}`);
} else {
  for (const [field, name] of [['vendor_name', 'vendor name'], ['invoice_number', 'invoice number'], ['issue_date', 'invoice date'], ['currency', 'currency'], ['total', 'total']]) {
    if (e[field] === null || e[field] === undefined) add('manual', 'missing_field', `The ${name} is missing or unreadable`);
  }
  if (!lines.length) add('manual', 'no_lines', 'No line items were found');
  for (const l of lines) if (n(l.amount) === null) add('manual', 'missing_field', `${label(l)} has no amount`);
  if (e.vendor_name && !lookup.vendor) {
    add('manual', 'unknown_vendor', `Vendor "${e.vendor_name}"${e.vendor_tax_id ? ` (tax id ${e.vendor_tax_id})` : ''} is not mapped to a QuickBooks vendor`);
  }
}

if (e && !issues.some((x) => x.severity === 'manual')) {
  // Arithmetic: each line, the lines against the subtotal, subtotal + tax against the total.
  // The raw extraction is used for quantity and price, so a missing value is not mistaken for 0.
  for (const l of lines) {
    const raw = e.line_items.find((x) => x.line_no === l.line_no) || {};
    if (raw.quantity == null || raw.unit_price == null) {
      add('approval', 'line_incomplete', `${label(l)}: quantity or unit price is missing, so the line cannot be checked`);
    } else if (Math.abs(Math.round(raw.quantity * raw.unit_price * 100 + 1e-7) - cents(l.amount)) > 1) {
      add('approval', 'line_math', `${label(l)}: ${raw.quantity} x ${raw.unit_price} is ${money(Math.round(raw.quantity * raw.unit_price * 100))}, the invoice says ${money(cents(l.amount))}`);
    }
  }
  const lineSum = lines.reduce((s, l) => s + cents(l.amount), 0);
  const subtotal = e.subtotal === null ? lineSum : cents(e.subtotal);
  const tax = e.tax === null ? 0 : cents(e.tax);
  const total = cents(e.total);
  if (e.subtotal !== null && Math.abs(lineSum - subtotal) > 1) {
    add('approval', 'subtotal_mismatch', `The lines add up to ${money(lineSum)}, the invoice says subtotal ${money(subtotal)}`);
  }
  if (Math.abs(subtotal + tax - total) > 1) {
    add('approval', 'total_mismatch', `Subtotal ${money(subtotal)} + tax ${money(tax)} is ${money(subtotal + tax)}, the invoice says total ${money(total)}`);
  }
  if (total <= 0) add('approval', 'not_positive', `The total is ${money(total)}: credit notes are not posted automatically`);

  // Dates
  const age = daysBetween(e.issue_date, today);
  if (age < -1) add('approval', 'future_date', `The invoice date ${e.issue_date} is in the future`);
  if (age > config.maxInvoiceAgeDays) add('approval', 'stale_date', `The invoice date ${e.issue_date} is ${age} days ago (limit ${config.maxInvoiceAgeDays})`);
  if (e.due_date && e.due_date < e.issue_date) add('approval', 'due_before_issue', `The due date ${e.due_date} is before the invoice date ${e.issue_date}`);

  // Currency
  if (!allowed.includes(e.currency)) add('approval', 'currency_not_allowed', `Currency ${e.currency} is not one of ${allowed.join(', ')}`);

  // Same vendor + same invoice number seen before (in any status but rejected/dead)
  for (const d of lookup.duplicates || []) {
    add('approval', 'duplicate_invoice', `Invoice number ${e.invoice_number} from this vendor was already received as invoice #${d.id} (${d.status}${d.billId ? `, bill ${d.billId}` : ''})`);
  }

  // Catalog: every line must match an item; matched prices must be near the catalog price
  for (const l of lines) {
    if (l.match_method === 'none' || !l.catalog_sku) {
      add('approval', 'unmatched_sku', `${label(l)} matches no catalog item`);
    } else if (n(l.catalog_unit_price) > 0) {
      const diff = (Number(l.unit_price) - Number(l.catalog_unit_price)) / Number(l.catalog_unit_price) * 100;
      if (Math.abs(diff) > config.priceTolerancePct) {
        add('approval', 'price_variance', `${label(l)}: unit price ${Number(l.unit_price).toFixed(2)} is ${diff > 0 ? '+' : ''}${diff.toFixed(1)}% from the catalog price ${Number(l.catalog_unit_price).toFixed(2)} (${l.catalog_sku})`);
      }
    }
  }

  // Size: big invoices always get a second pair of eyes
  if (total > cents(config.autoApproveLimit)) {
    add('approval', 'over_limit', `The total ${e.currency} ${money(total)} is above the auto-approve limit of ${money(cents(config.autoApproveLimit))}`);
  }
}

const route = issues.some((x) => x.severity === 'manual') ? 'manual' : issues.length ? 'approval' : 'auto';
return [{
  json: {
    invoiceId: parsed.invoiceId,
    route,
    issues,
    vendorId: lookup.vendor?.id ?? null,
    summary: {
      vendor: e?.vendor_name ?? null,
      invoiceNumber: e?.invoice_number ?? null,
      currency: e?.currency ?? null,
      total: e?.total ?? null,
      lines: lines.length,
      matched: lines.filter((l) => l.catalog_sku).length,
      file: parsed.fileName,
    },
  },
}];
