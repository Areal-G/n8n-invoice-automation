// Sends the six sample invoices through the running stack, one after another, and reports where each one ended up
// and what was read from it. Works with the stand-in Claude (default) or the real one (docker-compose.eval-real.yml).
// Run inside the compose network:  docker compose --profile test run --rm tests sh -c "npm ci && npm run eval"
// It empties the invoice tables first, like the end-to-end tests: run it on a local stack only.
import pg from 'pg';
import { renderInvoicePdf, sampleInvoices, isoDate } from './make-samples.mjs';

const N8N = process.env.N8N_URL || 'http://localhost:5679';
const MOCK = process.env.MOCK_URL || 'http://localhost:4011';
const SECRET = process.env.INVOICE_WEBHOOK_SECRET || 'change-me-to-a-long-random-string';
const db = new pg.Pool({ connectionString: process.env.INVOICES_DB_URL || 'postgres://n8n:n8n-local-only@localhost:5432/invoices' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FINAL = ['posted', 'awaiting_approval', 'needs_review', 'rejected', 'dead'];

await db.query('TRUNCATE invoice_files, invoices, invoice_lines, invoice_events, workflow_errors CASCADE');
await fetch(`${MOCK}/__calls`, { method: 'DELETE' });

const rows = [];
for (const spec of sampleInvoices(isoDate(new Date()))) {
  const form = new FormData();
  form.append('file', new Blob([await renderInvoicePdf(spec)], { type: 'application/pdf' }), spec.file);
  const t0 = Date.now();
  const res = await fetch(`${N8N}/webhook/invoice`, { method: 'POST', headers: { 'x-webhook-secret': SECRET }, body: form });
  const answered = Date.now() - t0;
  const id = (await res.json()).accepted?.[0]?.id;
  let inv;
  for (let i = 0; i < 1200 && !FINAL.includes(inv?.status); i++) {
    inv = (await db.query('SELECT * FROM invoices WHERE id = $1', [id])).rows[0];
    if (!FINAL.includes(inv?.status)) await sleep(100);
  }
  const lines = (await db.query('SELECT match_method FROM invoice_lines WHERE invoice_id = $1', [id])).rows;
  rows.push({
    file: spec.file, expect: spec.expect, status: inv?.status, codes: (inv?.issues || []).map((x) => x.code),
    vendor: inv?.vendor_name, number: inv?.invoice_number, total: inv?.total, lines: lines.length,
    matched: lines.filter((l) => l.match_method && l.match_method !== 'none').length,
    tokens: inv?.ai_tokens || 0, answered, secs: (Date.now() - t0) / 1000,
  });
}
await db.end();

for (const r of rows) {
  console.log(`${r.file.padEnd(24)} ${String(r.status).padEnd(17)} [${r.codes.join(', ')}]`);
  console.log(`  expected: ${r.expect}`);
  console.log(`  read: ${r.vendor} | ${r.number} | total ${r.total} | ${r.matched}/${r.lines} lines matched to the catalog`);
  console.log(`  answered in ${r.answered} ms, settled in ${r.secs.toFixed(1)} s, ${r.tokens} tokens`);
}
const tokens = rows.reduce((a, r) => a + r.tokens, 0);
console.log(`\n${rows.length} invoices, ${tokens} model tokens in total (${Math.round(tokens / rows.length)} per invoice).`);
