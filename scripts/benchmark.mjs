// Measures the pipeline against the stand-in services: how fast the sender gets its answer, and how long an
// invoice takes from arrival to a posted bill. The model and QuickBooks answer instantly here, so these numbers
// are the workflow's own overhead, not what you will see with the real APIs (Claude adds seconds per invoice).
// Run inside the compose network:  docker compose --profile test run --rm tests node scripts/benchmark.mjs [count]
// It clears the invoice tables first: do not point it at data you want to keep.
import pg from 'pg';
import { renderInvoicePdf, sampleInvoices, isoDate } from './make-samples.mjs';

const N8N = process.env.N8N_URL || 'http://localhost:5679';
const MOCK = process.env.MOCK_URL || 'http://localhost:4011';
const SECRET = process.env.INVOICE_WEBHOOK_SECRET || 'change-me-to-a-long-random-string';
const db = new pg.Pool({ connectionString: process.env.INVOICES_DB_URL || 'postgres://n8n:n8n-local-only@localhost:5432/invoices' });
const COUNT = Number(process.argv[2] || 20);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const clean = sampleInvoices(isoDate(new Date()))[0];
const pct = (list, p) => {
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};

async function upload(n) {
  const buf = await renderInvoicePdf({ ...clean, number: `AIS-BENCH-${String(n).padStart(4, '0')}` });
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/pdf' }), `bench-${n}.pdf`);
  const t0 = performance.now();
  const res = await fetch(`${N8N}/webhook/invoice`, { method: 'POST', headers: { 'x-webhook-secret': SECRET }, body: form });
  const ms = performance.now() - t0;
  const body = await res.json();
  if (res.status !== 202) throw new Error(`upload ${n}: ${res.status} ${JSON.stringify(body)}`);
  return { id: body.accepted[0].id, ms };
}

async function settle(ids) {
  for (;;) {
    const { rows } = await db.query("SELECT count(*)::int AS n FROM invoices WHERE id = ANY($1) AND status = 'posted'", [ids]);
    if (rows[0].n === ids.length) return;
    await sleep(100);
  }
}

async function phase(name, run) {
  await db.query('TRUNCATE invoice_files, invoices, invoice_lines, invoice_events, workflow_errors CASCADE');
  await fetch(`${MOCK}/__calls`, { method: 'DELETE' });
  const t0 = performance.now();
  const uploads = await run();
  await settle(uploads.map((u) => u.id));
  const wall = (performance.now() - t0) / 1000;
  const { rows } = await db.query(
    'SELECT extract(epoch FROM posted_at - received_at) AS s FROM invoices WHERE id = ANY($1)', [uploads.map((u) => u.id)]);
  const post = rows.map((r) => Number(r.s));
  const bills = (await (await fetch(`${MOCK}/__bills`)).json()).length;
  const ack = uploads.map((u) => u.ms);
  console.log(`${name}: ${uploads.length} invoices, ${bills} bills`);
  console.log(`  answer to sender   p50 ${pct(ack, 50).toFixed(0)} ms   p95 ${pct(ack, 95).toFixed(0)} ms`);
  console.log(`  arrival to posted  p50 ${pct(post, 50).toFixed(2)} s    p95 ${pct(post, 95).toFixed(2)} s`);
  console.log(`  wall time          ${wall.toFixed(1)} s (${(uploads.length / wall).toFixed(2)} invoices/s)`);
}

await phase('one at a time', async () => {
  const out = [];
  for (let n = 1; n <= COUNT; n++) {
    const u = await upload(n);
    await settle([u.id]);
    out.push(u);
  }
  return out;
});
await phase('burst (all at once)', () => Promise.all(Array.from({ length: COUNT }, (_, i) => upload(1000 + i))));
await db.end();
