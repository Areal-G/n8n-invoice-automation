// End-to-end tests: real n8n 3 on Postgres, the real six workflows, stand-in Claude / QuickBooks / Slack.
// Needs `docker compose up -d --wait` and scripts/setup.sh first. Postgres is not published to the host, so run
// them inside the compose network:  docker compose --profile test run --rm tests   (or: npm run test:e2e:docker)
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { renderInvoicePdf, sampleInvoices, postmarkSample, VENDORS, isoDate, addDays } from '../scripts/make-samples.mjs';

const N8N = process.env.N8N_URL || 'http://localhost:5679';
const MOCK = process.env.MOCK_URL || 'http://localhost:4011';
const SECRET = process.env.INVOICE_WEBHOOK_SECRET || 'change-me-to-a-long-random-string';
const db = new pg.Pool({ connectionString: process.env.INVOICES_DB_URL || 'postgres://n8n:n8n-local-only@localhost:5432/invoices' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = isoDate(new Date());
const S = Object.fromEntries(sampleInvoices(today).map((s) => [s.file.replace(/^\d+-|\.pdf$/g, ''), s]));
const variant = (base, over) => ({ ...S[base], ...over });

// ---------- talking to n8n and the stand-ins ----------
async function upload(buf, name = 'invoice.pdf', secret = SECRET) {
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/pdf' }), name);
  const res = await fetch(`${N8N}/webhook/invoice`, { method: 'POST', headers: { 'x-webhook-secret': secret }, body: form });
  return { status: res.status, body: await res.json().catch(() => null) };
}
async function postJson(path, body, secret = SECRET) {
  const res = await fetch(`${N8N}/webhook/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-webhook-secret': secret }, body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const send = async (spec) => upload(await renderInvoicePdf(spec), spec.file || 'invoice.pdf');
const replay = (body = { olderThanSeconds: 0 }) => postJson('invoice-retry', body);
// Approve / Reject links carry n8n's public base URL (WEBHOOK_URL); inside the compose network n8n is N8N_URL.
const local = (url) => { const u = new URL(url); return `${N8N}${u.pathname}${u.search}`; };
// A person clicks seconds after the message arrives; a test can click while the run is still between the Slack
// post and its Wait node, which n8n answers with 409 "running already". Such a click changes nothing: try again.
async function click(url, extra = '') {
  for (let i = 0; ; i++) {
    const res = await fetch(local(url) + extra);
    const body = await res.json().catch(() => null);
    if (res.status === 409 && /running already|about to resume/.test(body?.message || '') && i < 50) {
      await sleep(100);
      continue;
    }
    return { status: res.status, body };
  }
}

const calls = async () => (await fetch(`${MOCK}/__calls`)).json();
const callsTo = async (path) => (await calls()).filter((c) => c.path.startsWith(path));
const bills = async () => (await fetch(`${MOCK}/__bills`)).json();
const faults = (f) => fetch(`${MOCK}/__faults`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f) });

const row = async (id) => (await db.query('SELECT * FROM invoices WHERE id = $1', [id])).rows[0];
const count = async (sql, params = []) => Number((await db.query(sql, params)).rows[0].n);
async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  throw new Error(`timed out waiting for ${what}`);
}
const waitForStatus = (id, status, ms) => waitFor(async () => {
  const r = await row(id);
  return r?.status === status ? r : null;
}, `invoice ${id} to be ${status}`, ms);
const codes = (inv) => inv.issues.map((x) => x.code);
const approvalMessage = (number, kind = 'needs approval', ms) => waitFor(async () =>
  (await callsTo('/slack/')).find((c) => c.body.text?.includes(number) && c.body.text.includes(kind)), `the Slack "${kind}" message for ${number}`, ms);
const button = (msg, id) => msg.body.blocks.find((b) => b.type === 'actions').elements.find((e) => e.action_id === id).url;
const accept = async (spec) => {
  const r = await send(spec);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.accepted[0].id;
};

before(async () => { await db.query('SELECT 1'); });
after(async () => { await db.end(); });
beforeEach(async () => {
  // Let anything a previous test started settle (no invoice changed for a second), then start clean. Ids are not
  // reset, so a run left waiting by an earlier test can never act on a new test's invoice.
  await waitFor(async () => (await db.query("SELECT 1 FROM invoices WHERE updated_at > now() - interval '1 second'")).rowCount === 0, 'a quiet database', 15000);
  await sleep(200);
  await db.query('TRUNCATE invoice_files, invoices, invoice_lines, invoice_events, workflow_errors CASCADE');
  await fetch(`${MOCK}/__calls`, { method: 'DELETE' });
});

// =====================================================================================================
// Intake
// =====================================================================================================
test('the sender gets 202 in well under a second; the reading and posting happen afterwards', async () => {
  const buf = await renderInvoicePdf(S.clean);
  const t0 = Date.now();
  const r = await upload(buf, '01-clean.pdf');
  const ms = Date.now() - t0;
  assert.equal(r.status, 202);
  assert.equal(r.body.accepted.length, 1);
  assert.ok(ms < 1500, `answered in ${ms} ms`);
  const inv = await row(r.body.accepted[0].id);
  assert.ok(['received', 'processing', 'approved', 'posting', 'posted'].includes(inv.status));
  await waitForStatus(inv.id, 'posted');
});

test('clean invoice: read, every line matched by SKU, posted once; every step recorded', async () => {
  const id = await accept(S.clean);
  const inv = await waitForStatus(id, 'posted');
  assert.equal(inv.route, 'auto');
  assert.equal(inv.decided_by, 'rule: auto-approve');
  assert.deepEqual(inv.issues, []);
  assert.equal(inv.vendor_name, 'Acme Industrial Supply LLC');
  assert.equal(inv.invoice_number, 'AIS-26-10482');
  assert.equal(inv.total, '668.27');
  assert.ok(inv.ai_tokens > 0);

  const lines = (await db.query('SELECT * FROM invoice_lines WHERE invoice_id = $1 ORDER BY line_no', [id])).rows;
  assert.equal(lines.length, 5);
  assert.ok(lines.every((l) => l.match_method === 'sku' && l.catalog_id));

  const [ai, ...moreAi] = await callsTo('/v1/messages');
  assert.equal(moreAi.length, 0);
  assert.equal(ai.headers['x-api-key'], 'set');
  assert.equal(ai.body.output_config.format.type, 'json_schema');
  assert.equal(ai.body.temperature, undefined);
  assert.match(ai.body.messages[0].content, /^<invoice_text>\n[\s\S]*AIS-26-10482[\s\S]*<\/invoice_text>$/);

  const [qbo, ...moreQbo] = await callsTo('/v3/company/');
  assert.equal(moreQbo.length, 0);
  assert.equal(qbo.headers.authorization, 'set');
  assert.deepEqual(qbo.query, { requestid: `invoice-${id}`, minorversion: '75' });
  const [{ bill }] = await bills();
  assert.equal(bill.Id, inv.bill_id);
  assert.equal(bill.TotalAmt, 668.27, 'the bill equals the amount due');
  assert.equal(bill.VendorRef.value, '56');
  assert.deepEqual(bill.Line.map((l) => l.ItemBasedExpenseLineDetail?.ItemRef.value ?? 'tax'), ['101', '103', '104', '106', '107', 'tax']);

  assert.equal((await callsTo('/slack/')).length, 0, 'nobody is bothered with a clean invoice');
  const events = (await db.query('SELECT to_status FROM invoice_events WHERE invoice_id = $1 ORDER BY id', [id])).rows.map((e) => e.to_status);
  assert.deepEqual(events, ['received', 'processing', 'approved', 'posting', 'posted']);
});

test('email (Postmark inbound): the PDF is processed, the logo is skipped, sender and subject are kept', async () => {
  const r = await postJson('invoice', await postmarkSample(today));
  assert.equal(r.status, 202);
  assert.deepEqual(r.body.skipped, [{ file: 'logo.png', reason: 'not a PDF' }]);
  const id = r.body.accepted[0].id;
  await waitForStatus(id, 'posted');
  const { rows: [file] } = await db.query('SELECT f.* FROM invoice_files f JOIN invoices i ON i.file_id = f.id WHERE i.id = $1', [id]);
  assert.equal(file.source, 'email');
  assert.equal(file.sender, 'billing@packright.example');
  assert.equal(file.subject, 'Invoice PR-118377 from PackRight Packaging Co.');
  assert.equal((await bills()).length, 1);
});

test('the same file sent twice at the same moment: one invoice, one bill; later copies answer 200 duplicate', async () => {
  const buf = await renderInvoicePdf(S.clean);
  const [a, b] = await Promise.all([upload(buf), upload(buf)]);
  assert.deepEqual([a.status, b.status].sort(), [200, 202]);
  const first = [a, b].find((x) => x.status === 202);
  const dup = [a, b].find((x) => x.status === 200);
  assert.equal(dup.body.duplicate, true);
  await waitForStatus(first.body.accepted[0].id, 'posted');

  const again = await upload(buf);
  assert.equal(again.status, 200);
  assert.deepEqual(again.body.duplicates, [{ file: 'invoice.pdf', existingId: first.body.accepted[0].id }]);
  assert.equal(await count('SELECT count(*) AS n FROM invoices'), 1);
  assert.equal((await bills()).length, 1);
});

test('wrong webhook secret: 403, nothing stored or called', async () => {
  const r = await upload(await renderInvoicePdf(S.clean), 'x.pdf', 'wrong-secret');
  assert.equal(r.status, 403);
  await sleep(300);
  assert.equal(await count('SELECT count(*) AS n FROM invoices'), 0);
  assert.equal((await calls()).length, 0);
});

test('a file that is not a PDF is refused with 422, whatever its name', async () => {
  const r = await upload(Buffer.from('<html>Your invoice is ready, log in here</html>'), 'invoice.pdf');
  assert.equal(r.status, 422);
  assert.deepEqual(r.body.errors, ['invoice.pdf: not a PDF']);
  assert.equal(await count('SELECT count(*) AS n FROM invoice_files'), 0);
});

// =====================================================================================================
// The checks: each reason sends the invoice to a person, with that reason in the Slack message
// =====================================================================================================
const CHECKS = [
  ['lines that do not add up to the subtotal', S['math-error'], ['subtotal_mismatch']],
  ['a line whose amount is not quantity x price', variant('clean', { number: 'AIS-26-20001', lines: S.clean.lines.map((l, i) => (i === 1 ? { ...l, amount: 131.4 } : l)) }), ['line_math']],
  ['a total above the auto-approve limit', S['over-limit'], ['over_limit']],
  ['a line that matches no catalog item', S['unknown-sku'], ['unmatched_sku']],
  ['an invoice date in the future', variant('clean', { number: 'AIS-26-20002', issueDate: addDays(today, 10), dueDate: addDays(today, 40) }), ['future_date']],
  ['an invoice date older than the limit', variant('clean', { number: 'AIS-26-20003', issueDate: addDays(today, -400), dueDate: addDays(today, -370) }), ['stale_date']],
  ['a currency outside the allowed list', variant('clean', { number: 'AIS-26-20004', currency: 'JPY' }), ['currency_not_allowed']],
  ['a unit price far from the catalog price', variant('clean', { number: 'AIS-26-20005', lines: S.clean.lines.map((l, i) => (i === 0 ? { ...l, unit: 5.1 } : l)) }), ['price_variance']],
];
for (const [what, spec, expected] of CHECKS) {
  test(`check: ${what} -> approval request in Slack, nothing posted`, async () => {
    const id = await accept(spec);
    const inv = await waitForStatus(id, 'awaiting_approval');
    assert.deepEqual(codes(inv), expected);
    assert.equal(inv.route, 'approval');
    const msg = await approvalMessage(spec.number);
    assert.equal(msg.path, '/slack/ap-approvals');
    assert.match(JSON.stringify(msg.body.blocks), new RegExp(inv.issues[0].message.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(button(msg, 'approve'), /\/webhook-waiting\/\d+\?signature=[0-9a-f]+&decision=approve$/);
    await waitFor(async () => (await row(id)).approval_requested_at, 'approval_requested_at');
    assert.equal((await callsTo('/v3/company/')).length, 0);
  });
}

test('the description match: a line without a SKU is matched to the catalog by pg_trgm similarity', async () => {
  const id = await accept(S['unknown-sku']);
  await waitForStatus(id, 'awaiting_approval');
  const lines = (await db.query('SELECT l.*, c.sku AS catalog_sku FROM invoice_lines l LEFT JOIN catalog c ON c.id = l.catalog_id WHERE invoice_id = $1 ORDER BY line_no', [id])).rows;
  assert.deepEqual(lines.map((l) => [l.match_method, l.catalog_sku]), [['sku', 'GLV-NIT-L'], ['description', 'EYE-SAF-CLR'], ['none', null]]);
  assert.ok(lines[1].match_score >= 0.35 && lines[1].match_score < 1, `score ${lines[1].match_score}`);
});

test('duplicate invoice number: a re-sent copy (different file, same vendor and number) goes to a person', async () => {
  const first = await accept(S.clean);
  const posted = await waitForStatus(first, 'posted');
  const second = await accept(S['duplicate-number']);
  const inv = await waitForStatus(second, 'awaiting_approval');
  assert.deepEqual(codes(inv), ['duplicate_invoice']);
  assert.equal(inv.issues[0].message, `Invoice number AIS-26-10482 from this vendor was already received as invoice #${first} (posted, bill ${posted.bill_id})`);
  assert.equal((await bills()).length, 1);
});

test('two different files of the same invoice at the same moment: never two bills', async () => {
  const [a, b] = await Promise.all([send(S.clean), send(S['duplicate-number'])]);
  const ids = [a.body.accepted[0].id, b.body.accepted[0].id];
  const done = await Promise.all(ids.map((id) => waitFor(async () => {
    const r = await row(id);
    return ['posted', 'awaiting_approval'].includes(r.status) ? r : null;
  }, `invoice ${id} to settle`)));
  assert.ok(done.some((r) => codes(r).includes('duplicate_invoice')), 'at least one of them saw the other');
  assert.ok((await bills()).length <= 1);
});

// =====================================================================================================
// Human approval
// =====================================================================================================
test('unknown SKU -> Slack -> Approve via the resume URL -> the bill is posted once; a second click changes nothing', async () => {
  const id = await accept(S['unknown-sku']);
  await waitForStatus(id, 'awaiting_approval');
  const msg = await approvalMessage('BSP-2026-0907');

  const r = await click(button(msg, 'approve'));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, invoiceId: id, status: 'approved', message: 'Approved. The bill is being posted to QuickBooks.' });
  const inv = await waitForStatus(id, 'posted');
  assert.equal(inv.decided_by, 'slack link');

  const [{ bill }] = await bills();
  assert.equal(bill.TotalAmt, Number(inv.total));
  const unmatched = bill.Line.find((l) => l.Description.startsWith('BSP-RESP-N95'));
  assert.deepEqual(unmatched.AccountBasedExpenseLineDetail, { AccountRef: { value: '7' } }, 'the unmatched line goes to the expense account');

  const second = await click(button(msg, 'approve'));
  assert.equal(second.status, 409);
  await sleep(500);
  assert.equal((await bills()).length, 1);
  assert.equal((await callsTo('/v3/company/')).length, 1);
});

test('Reject: the invoice is closed with the reason, nothing is posted', async () => {
  const id = await accept(S['math-error']);
  await waitForStatus(id, 'awaiting_approval');
  const msg = await approvalMessage('PR-118204');
  const r = await click(button(msg, 'reject'), '&by=Dana&reason=Subtotal%20is%20wrong');
  assert.equal(r.status, 200);
  assert.equal(r.body.status, 'rejected');
  const inv = await row(id);
  assert.equal(inv.status, 'rejected');
  assert.equal(inv.decided_by, 'Dana (link)');
  assert.equal(inv.reject_reason, 'Subtotal is wrong');
  assert.ok(inv.done_at);
  await sleep(500);
  assert.equal((await callsTo('/v3/company/')).length, 0);
});

test('a tampered link gets 401, an unknown decision 400; the invoice keeps waiting and the real link still works', async () => {
  const id = await accept(S['over-limit']);
  await waitForStatus(id, 'awaiting_approval');
  const url = button(await approvalMessage('NEW-55120'), 'approve');
  const forged = url.replace(/signature=([0-9a-f])/, (m, c) => `signature=${c === '0' ? '1' : '0'}`);
  assert.equal((await click(forged)).status, 401);
  assert.equal((await click(url.replace('decision=approve', 'decision=yes'))).status, 400);
  assert.equal((await row(id)).status, 'awaiting_approval');
  assert.equal((await click(url)).status, 200);
  await waitForStatus(id, 'posted');
});

test('the first decision wins: a request re-sent from the runbook, then a click on the old message, answers 409', async () => {
  const id = await accept(S['over-limit']);
  await waitForStatus(id, 'awaiting_approval');
  const oldMsg = await approvalMessage('NEW-55120');
  const resent = await postJson('invoice-approval-request', { invoiceId: id });
  assert.equal(resent.status, 200);
  const newMsg = await waitFor(async () => (await callsTo('/slack/')).filter((c) => c.body.text?.includes('NEW-55120'))[1], 'the re-sent request');
  assert.notEqual(button(newMsg, 'approve'), button(oldMsg, 'approve'), 'a new run, a new link');

  assert.equal((await click(button(newMsg, 'reject'))).status, 200);
  const late = await click(button(oldMsg, 'approve'));
  assert.equal(late.status, 409);
  assert.equal(late.body.status, 'rejected');
  assert.equal((await row(id)).status, 'rejected');
});

test('no answer: a reminder, then the escalation channel; the escalation\'s button still approves', { timeout: 240000 }, async () => {
  const id = await accept(S['math-error']);
  await waitForStatus(id, 'awaiting_approval');
  await approvalMessage('PR-118204');
  // Re-send the request with a one-second reminder interval (n8n checks waiting runs once a minute).
  await postJson('invoice-approval-request', { invoiceId: id, remindAfterSeconds: 1, maxReminders: 1 });
  const reminder = await approvalMessage('PR-118204', 'Reminder', 100000);
  assert.equal(reminder.path, '/slack/ap-approvals');
  const escalation = await approvalMessage('PR-118204', 'Escalation', 100000);
  assert.equal(escalation.path, '/slack/ap-escalations');
  const inv = await row(id);
  assert.equal(inv.reminders, 2);
  assert.ok(inv.escalated_at);
  assert.equal((await click(button(escalation, 'approve'))).status, 200);
  await waitForStatus(id, 'posted');
});

// =====================================================================================================
// Invoices that cannot be posted at all
// =====================================================================================================
test('unknown vendor: needs review, Slack says what to do, nothing is posted', async () => {
  const id = await accept(S['unknown-vendor']);
  const inv = await waitForStatus(id, 'needs_review');
  assert.equal(inv.route, 'manual');
  assert.deepEqual(codes(inv), ['unknown_vendor']);
  const msg = await waitFor(async () => (await callsTo('/slack/')).find((c) => /needs review/.test(c.body.text || '')), 'the review message');
  assert.match(msg.body.text, /Coastal Janitorial Supply.*not mapped to a QuickBooks vendor/);
  assert.match(msg.body.text, /Add the vendor to the vendors table/);
  assert.equal((await callsTo('/v3/company/')).length, 0);
});

test('the model returns no structured result: needs review, with the reason', async () => {
  const id = await accept(variant('clean', { number: 'AIS-26-20006', notes: ['FORCE_AI_NO_JSON'] }));
  const inv = await waitForStatus(id, 'needs_review');
  assert.deepEqual(codes(inv), ['unreadable']);
  assert.match(inv.issues[0].message, /no readable invoice record/);
});

// =====================================================================================================
// Failures, retries and idempotency
// =====================================================================================================
test('Claude down: three tries, then the run fails, ops get an alert, the invoice waits for a retry', async () => {
  const id = await accept(variant('clean', { number: 'AIS-26-20007', notes: ['FORCE_AI_ERROR'] }));
  const alert = await waitFor(async () => (await callsTo('/slack/')).find((c) => /failed at/.test(c.body.text || '')), 'the error alert', 40000);
  assert.match(alert.body.text, /^Invoices 2\/6: process invoice .* failed at "Claude: read invoice"/);
  assert.equal((await callsTo('/v1/messages')).length, 3);
  const inv = await row(id);
  assert.equal(inv.status, 'processing');
  assert.equal(inv.attempts, 1);
  const err = await waitFor(async () => (await db.query('SELECT * FROM workflow_errors')).rows[0], 'the workflow_errors row');
  assert.equal(err.node, 'Claude: read invoice');
});

test('QuickBooks down: the run fails and alerts; the replay posts the bill exactly once', async () => {
  await faults({ qbo: 3 });
  const id = await accept(S.clean);
  const alert = await waitFor(async () => (await callsTo('/slack/')).find((c) => /failed at/.test(c.body.text || '')), 'the error alert', 40000);
  assert.match(alert.body.text, /failed at "QuickBooks: create bill"/);
  assert.equal((await callsTo('/v3/company/')).length, 3);
  assert.equal((await row(id)).status, 'posting');
  assert.equal((await bills()).length, 0);

  // The lease (LEASE_MINUTES) protects a run that is still going; pretend it expired.
  await db.query("UPDATE invoices SET claimed_at = now() - interval '1 hour' WHERE id = $1", [id]);
  const r = await replay();
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.retried, [id]);
  const inv = await waitForStatus(id, 'posted');
  assert.equal(inv.attempts, 3, 'read once, posted on the second posting attempt');
  assert.equal((await bills()).length, 1);
});

test('crash after QuickBooks created the bill but before it was saved: the replay gets the same bill back, not a second one', async () => {
  const id = await accept(S.clean);
  const posted = await waitForStatus(id, 'posted');
  // Simulate the crash: the bill exists in QuickBooks, the invoice row never heard about it.
  await db.query("UPDATE invoices SET status = 'posting', bill_id = NULL, posted_at = NULL, claimed_at = now() - interval '1 hour' WHERE id = $1", [id]);

  const r = await replay();
  assert.deepEqual(r.body.retried, [id]);
  const inv = await waitForStatus(id, 'posted');
  assert.equal(inv.bill_id, posted.bill_id);
  const qboCalls = await callsTo('/v3/company/');
  assert.equal(qboCalls.length, 2);
  assert.deepEqual(qboCalls.map((c) => c.query.requestid), [`invoice-${id}`, `invoice-${id}`]);
  assert.equal((await bills()).length, 1);
});

test('replaying a posted invoice does nothing', async () => {
  const id = await accept(S.clean);
  await waitForStatus(id, 'posted');
  await fetch(`${MOCK}/__calls`, { method: 'DELETE' });
  const r = await replay();
  assert.deepEqual(r.body, { retried: [], gaveUp: [], approvalsResent: [] });
  await sleep(500);
  assert.equal((await calls()).length, 0);
});

test('an invoice is processed by one run at a time: a fresh lease is never taken over', async () => {
  const { rows: [{ id }] } = await db.query(`
    WITH f AS (INSERT INTO invoice_files (sha256, file_name, size_bytes, content, source) VALUES ('lease-test', 'x.pdf', 1, '\\x00', 'upload') RETURNING id)
    INSERT INTO invoices (file_id, status, attempts, claimed_at) SELECT id, 'processing', 1, now() FROM f RETURNING id`);
  const r = await replay(); // a forced replay re-runs it, but "Claim invoice" refuses while the lease is fresh
  assert.deepEqual(r.body.retried, [Number(id)]);
  const inv = await row(id);
  assert.equal(inv.attempts, 1);
  assert.equal(inv.status, 'processing');
  assert.equal((await calls()).length, 0, 'no Claude, QuickBooks or Slack for an invoice another run holds');
});

test('after the attempt limit the invoice is marked dead and Slack lists it', async () => {
  const { rows: [{ id }] } = await db.query(`
    WITH f AS (INSERT INTO invoice_files (sha256, file_name, size_bytes, content, source) VALUES ('dead-test', 'x.pdf', 1, '\\x00', 'upload') RETURNING id)
    INSERT INTO invoices (file_id, status, attempts, claimed_at, vendor_name, invoice_number)
    SELECT id, 'posting', 5, now() - interval '1 hour', 'Acme Industrial Supply LLC', 'AIS-9' FROM f RETURNING id`);
  const r = await replay();
  assert.deepEqual(r.body.gaveUp, [Number(id)]);
  assert.equal((await row(id)).status, 'dead');
  const [slack] = await callsTo('/slack/');
  assert.match(slack.body.text, /Gave up on 1 invoice/);
  assert.match(slack.body.text, new RegExp(`#${id} Acme Industrial Supply LLC AIS-9 \\(5 attempts\\)`));
});

test('an approval request that never reached Slack is sent again by the retry workflow', async () => {
  await faults({ slack: 3 }); // the approval run's three tries all fail
  const id = await accept(S['over-limit']);
  await waitFor(async () => (await db.query('SELECT 1 FROM workflow_errors')).rowCount > 0, 'the failed approval run');
  let inv = await row(id);
  assert.equal(inv.status, 'awaiting_approval');
  assert.equal(inv.approval_requested_at, null);

  const r = await replay();
  assert.deepEqual(r.body.approvalsResent, [id]);
  await approvalMessage('NEW-55120');
  inv = await waitFor(async () => { const x = await row(id); return x.approval_requested_at ? x : null; }, 'approval_requested_at');
  assert.equal(inv.status, 'awaiting_approval');
});

test('the daily pipeline view adds it up', async () => {
  const a = await accept(S.clean);
  const b = await accept(S['over-limit']);
  await waitForStatus(a, 'posted');
  await waitForStatus(b, 'awaiting_approval');
  const { rows: [day] } = await db.query('SELECT * FROM invoice_pipeline_daily');
  assert.equal(Number(day.invoices), 2);
  assert.equal(Number(day.posted), 1);
  assert.equal(Number(day.posted_untouched), 1);
  assert.equal(Number(day.awaiting_approval), 1);
  assert.equal(Number(day.auto_rate_pct), 50);
  assert.ok(Number(day.median_seconds_to_post_auto) < 10);
  const { rows: queue } = await db.query('SELECT * FROM approval_queue');
  assert.equal(queue.length, 1);
  assert.match(queue[0].why, /above the auto-approve limit/);
});
