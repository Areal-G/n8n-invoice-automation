// n8n Code node "Parse extraction" (run once for all items).
// Turns the model's JSON answer (structured outputs) into clean, typed values. Nothing here decides anything:
// numbers become numbers (or null), dates become real calendar dates (or null), text is trimmed and capped.
// A missing or malformed answer gives extraction = null with the reason; "Decide route" sends it to a person.
const built = $('Build AI request').all();

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const text = (v, max = 200) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
  return s || null;
};
function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string') return null;
  let s = v.trim().replace(/[^\d.,()-]/g, '');
  const negative = /^\(.*\)$/.test(s) || s.startsWith('-');
  s = s.replace(/[()-]/g, '');
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.'); // 1.234,56 / 12,50
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return s && Number.isFinite(n) ? (negative ? -n : n) : null;
}
function isoDate(v) {
  const s = text(v, 40);
  if (!s) return null;
  let y, m, d, match;
  if ((match = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) [, y, m, d] = match.map(Number);
  else if ((match = s.match(/^(\d{1,2}) ([A-Za-z]{3})[a-z]*\.? (\d{4})$/))) { d = Number(match[1]); m = MONTHS[match[2].toLowerCase()]; y = Number(match[3]); }
  else if ((match = s.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})$/))) { m = MONTHS[match[1].toLowerCase()]; d = Number(match[2]); y = Number(match[3]); }
  else return null; // 03/04/2026 is ambiguous (March or April): better a person than a guess
  const date = new Date(Date.UTC(y, (m || 0) - 1, d));
  const ok = m && date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
  return ok ? date.toISOString().slice(0, 10) : null;
}

const out = [];
$input.all().forEach((item, i) => {
  const base = built[i].json;
  const response = item.json;
  const answer = (response.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  let raw = null;
  try { raw = answer ? JSON.parse(answer) : null; } catch { raw = null; }
  const usage = response.usage || {};
  const result = {
    invoiceId: base.invoiceId,
    fileName: base.fileName,
    inputMode: base.inputMode,
    model: response.model || null,
    aiTokens: (usage.input_tokens || 0) + (usage.output_tokens || 0),
    extraction: null,
    problem: null,
  };

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    result.problem = response.error?.message
      || (response.stop_reason === 'refusal' ? 'the model declined to read it'
        : response.stop_reason === 'max_tokens' ? 'the answer was cut off (max_tokens)'
          : 'the model returned no readable invoice record');
  } else {
    const lines = (Array.isArray(raw.line_items) ? raw.line_items : [])
      .slice(0, 200)
      .map((l) => ({
        sku: text(l?.sku, 60),
        description: text(l?.description, 300),
        quantity: num(l?.quantity),
        unit_price: num(l?.unit_price),
        amount: num(l?.amount),
      }))
      .filter((l) => l.description || l.amount !== null)
      .map((l, n) => ({ line_no: n + 1, ...l, description: l.description || '(no description)' }));
    const currency = text(raw.currency, 10)?.toUpperCase() ?? null;
    result.extraction = {
      vendor_name: text(raw.vendor_name),
      vendor_tax_id: text(raw.vendor_tax_id, 40),
      invoice_number: text(raw.invoice_number, 60),
      issue_date: isoDate(raw.issue_date),
      due_date: isoDate(raw.due_date),
      currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : null,
      subtotal: num(raw.subtotal),
      tax: num(raw.tax),
      total: num(raw.total),
      line_items: lines,
    };
  }
  out.push({ json: result, pairedItem: { item: i } });
});
return out;
