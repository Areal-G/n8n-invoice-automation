// Builds the importable n8n workflow files in workflows/ from this script and the Code node sources in src/.
// Run: node scripts/build-workflows.mjs   (CI fails if the committed JSON differs from this output)
//
// Why generate the JSON? Workflow files are hard to review by hand: code sits in escaped strings and node ids
// change on every edit. Here the Code nodes live in src/*.js (unit-tested), node ids are stable,
// and a diff of this file shows what really changed.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const code = (file) => readFileSync(join(root, 'src', file), 'utf8');

export const IDS = {
  intake: 'InvIntake00000001',
  process: 'InvProcess0000001',
  approval: 'InvApproval000001',
  post: 'InvPostBill000001',
  retry: 'InvRetry000000001',
  error: 'InvErrorAlert0001',
};

const CREDS = {
  webhook: { httpHeaderAuth: { id: 'cred-inv-webhook', name: 'Invoice webhook secret' } },
  postgres: { postgres: { id: 'cred-inv-postgres', name: 'Invoices database' } },
  anthropic: { anthropicApi: { id: 'cred-inv-anthropic', name: 'Anthropic' } },
  qbo: { httpHeaderAuth: { id: 'cred-inv-qbo', name: 'QuickBooks token' } },
};

// ---------- helpers that write n8n node JSON ----------
const uuid = (seed) => {
  const h = createHash('sha1').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
function builder(workflowKey) {
  const node = (name, type, typeVersion, position, parameters, extra = {}) =>
    ({ id: uuid(`${workflowKey}/${name}`), name, type, typeVersion, position, parameters, ...extra });
  return {
    node,
    code: (name, position, jsCode, extra) => node(name, 'n8n-nodes-base.code', 2, position, { jsCode }, extra),
    sql: (name, position, query, params, extra = {}) => node(name, 'n8n-nodes-base.postgres', 2.9, position, {
      operation: 'executeQuery',
      query,
      options: params ? { queryReplacement: params } : {},
    }, { credentials: CREDS.postgres, ...extra }),
    note: (name, position, [width, height], content, color = 7) =>
      node(name, 'n8n-nodes-base.stickyNote', 1, position, { content, width, height, color }),
    respond: (name, position, responseCode, responseBody) => node(name, 'n8n-nodes-base.respondToWebhook', 1.1, position, {
      respondWith: 'json', responseBody, options: { responseCode },
    }),
    ifNode: (name, position, conditions) => node(name, 'n8n-nodes-base.if', 2.2, position, { conditions, options: {} }),
    run: (name, position, workflowId, wait, extra = {}) => node(name, 'n8n-nodes-base.executeWorkflow', 1.1, position, {
      source: 'database',
      workflowId: { __rl: true, value: workflowId, mode: 'id' },
      mode: 'each',
      options: { waitForSubWorkflow: wait },
    }, extra),
    webhook: (name, position, httpMethod, path, responseMode) => node(name, 'n8n-nodes-base.webhook', 2, position, {
      httpMethod, path, authentication: 'headerAuth', responseMode, options: {},
    }, { webhookId: uuid(`webhook/${path}`), credentials: CREDS.webhook }),
  };
}
let condN = 0;
const condition = (leftValue, operation, rightValue = '', type = 'string') => ({
  id: uuid(`cond/${++condN}`),
  leftValue,
  rightValue,
  operator: ['true', 'false', 'notEmpty', 'empty'].includes(operation)
    ? { type, operation, singleValue: true }
    : { type, operation },
});
const all = (...list) => ({
  options: { caseSensitive: true, leftValue: '', typeValidation: 'loose', version: 2 },
  conditions: list,
  combinator: 'and',
});
const switchOn = (b, name, position, expression, keys) => b.node(name, 'n8n-nodes-base.switch', 3.2, position, {
  rules: {
    values: keys.map((key) => ({
      conditions: all(condition(expression, 'equals', key)),
      renameOutput: true,
      outputKey: key,
    })),
  },
  options: {},
});
const connect = (pairs) => {
  const c = {};
  for (const [from, to, output = 0] of pairs) {
    c[from] ??= { main: [] };
    while (c[from].main.length <= output) c[from].main.push([]);
    c[from].main[output].push({ node: to, type: 'main', index: 0 });
  }
  return c;
};
const workflow = (key, name, nodes, pairs, settings = {}) => ({
  id: IDS[key],
  name,
  nodes,
  connections: connect(pairs),
  settings: { executionOrder: 'v1', saveDataErrorExecution: 'all', saveDataSuccessExecution: 'all', ...settings },
  pinData: {},
  active: false,
  tags: [],
});

const CONFIG = [
  ['model', 'string', "={{ $env.INVOICE_AI_MODEL || 'claude-sonnet-5-5' }}"],
  ['autoApproveLimit', 'number', '={{ Number($env.AUTO_APPROVE_LIMIT || 5000) }}'],
  ['allowedCurrencies', 'string', "={{ $env.ALLOWED_CURRENCIES || 'USD,EUR,GBP,CAD' }}"],
  ['matchThreshold', 'number', '={{ Number($env.MATCH_THRESHOLD || 0.35) }}'],
  ['priceTolerancePct', 'number', '={{ Number($env.PRICE_TOLERANCE_PCT || 10) }}'],
  ['maxInvoiceAgeDays', 'number', '={{ Number($env.MAX_INVOICE_AGE_DAYS || 180) }}'],
  ['qboBaseUrl', 'string', "={{ $env.QBO_BASE_URL || 'https://quickbooks.api.intuit.com' }}"],
  ['qboRealmId', 'string', "={{ $env.QBO_REALM_ID || '' }}"],
  ['qboExpenseAccountId', 'string', "={{ $env.QBO_EXPENSE_ACCOUNT_ID || '' }}"],
  ['qboTaxAccountId', 'string', "={{ $env.QBO_TAX_ACCOUNT_ID || '' }}"],
  ['slackWebhookUrl', 'string', "={{ $env.SLACK_WEBHOOK_URL || '' }}"],
  ['slackEscalationWebhookUrl', 'string', "={{ $env.SLACK_ESCALATION_WEBHOOK_URL || $env.SLACK_WEBHOOK_URL || '' }}"],
  ['remindAfterSeconds', 'number', '={{ Number($json.body?.remindAfterSeconds ?? Number($env.APPROVAL_REMIND_MINUTES || 240) * 60) }}'],
  ['maxReminders', 'number', '={{ Number($json.body?.maxReminders ?? ($env.APPROVAL_MAX_REMINDERS || 2)) }}'],
  ['maxAttempts', 'number', '={{ Number($env.MAX_ATTEMPTS || 5) }}'],
  ['leaseMinutes', 'number', '={{ Number($env.LEASE_MINUTES || 10) }}'],
];
const configNode = (b, position, extra = []) => b.node('Config', 'n8n-nodes-base.set', 3.4, position, {
  mode: 'manual',
  includeOtherFields: true,
  assignments: { assignments: [...CONFIG, ...extra].map(([name, type, value]) => ({ id: uuid(`config/${name}`), name, type, value })) },
  options: {},
});
const slackPost = (b, name, position, url, body) => b.node(name, 'n8n-nodes-base.httpRequest', 4.2, position, {
  method: 'POST', url, sendBody: true, specifyBody: 'json', jsonBody: body, options: { timeout: 10000 },
}, { retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 });
const CFG = "$('Config').first().json";

// =====================================================================================================
// 1. Intake: store each PDF once and answer in milliseconds; the slow work happens in "Process invoice".
// =====================================================================================================
const bi = builder('intake');
const intake = workflow('intake', 'Invoices 1/6: intake (upload or email, store once, accept)', [
  bi.note('About', [-40, -200], [1700, 150],
    '## Intake: answer fast, then hand over\n`POST /webhook/invoice` with a multipart PDF upload or a Postmark inbound email (JSON, PDFs in `Attachments`). Every PDF is stored once: the SHA-256 of its bytes is a unique key, so a re-sent file answers **200 duplicate**. New invoices get **202 Accepted** and *Process invoice* starts without the caller waiting on Claude or QuickBooks.'),
  bi.webhook('Invoice inbox', [0, 120], 'POST', 'invoice', 'responseNode'),
  bi.code('Normalize upload', [220, 120], code('normalize-upload.js')),
  bi.ifNode('Any PDF?', [440, 120], all(condition('={{ $json.route }}', 'equals', 'valid'))),
  bi.sql('Save file once', [680, 0],
    `WITH f AS (
  SELECT $1::jsonb AS j, decode($1::jsonb #>> '{file,base64}', 'base64') AS bytes
), new_file AS (
  INSERT INTO invoice_files (sha256, file_name, size_bytes, content, source, sender, subject)
  SELECT encode(sha256(f.bytes), 'hex'), f.j #>> '{file,name}', length(f.bytes), f.bytes,
         f.j ->> 'source', f.j ->> 'sender', f.j ->> 'subject'
  FROM f
  ON CONFLICT (sha256) DO NOTHING
  RETURNING id
), new_invoice AS (
  INSERT INTO invoices (file_id) SELECT id FROM new_file RETURNING id
)
SELECT (SELECT id FROM new_invoice) AS id,
       (SELECT i.id FROM invoices i JOIN invoice_files x ON x.id = i.file_id, f
        WHERE x.sha256 = encode(sha256(f.bytes), 'hex')) AS existing_id;`,
    '={{ [JSON.stringify({ file: $json.file, source: $json.source, sender: $json.sender, subject: $json.subject })] }}',
    { notes: 'The unique SHA-256 key makes this safe even when the same file arrives twice at the same moment.' }),
  bi.code('Summarize intake', [900, 0], code('summarize-intake.js')),
  bi.respond('Respond', [1120, 0], '={{ $json.statusCode }}', '={{ $json.response }}'),
  bi.code('New invoices', [1340, 0], [
    '// One item per new invoice id, so each one gets its own "Process invoice" run.',
    "return $('Summarize intake').first().json.startIds.map((id) => ({ json: { id } }));",
  ].join('\n')),
  bi.run('Start processing', [1560, 0], IDS.process, false),
  bi.respond('422 Invalid', [680, 240], 422, '={{ { ok: false, errors: $json.errors } }}'),
], [
  ['Invoice inbox', 'Normalize upload'],
  ['Normalize upload', 'Any PDF?'],
  ['Any PDF?', 'Save file once', 0],
  ['Any PDF?', '422 Invalid', 1],
  ['Save file once', 'Summarize intake'],
  ['Summarize intake', 'Respond'],
  ['Respond', 'New invoices'],
  ['New invoices', 'Start processing'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 2. Process invoice: one invoice id in. Read -> check -> match -> decide -> hand over (post, person, review).
// =====================================================================================================
const bp = builder('process');
const processInvoice = workflow('process', 'Invoices 2/6: process invoice (read, check, match, decide)', [
  bp.note('About', [-40, -260], [3500, 170],
    '## Process one invoice\n**Claim** it with a lease (a second run for the same invoice gets nothing and stops), then **read** it: PDF text → Claude, answering in JSON that must match a fixed schema (structured outputs). The model only transcribes; **code decides**: arithmetic in cents, dates, currency, required fields, duplicate vendor + invoice number, and **SKU matching** in Postgres (exact SKU, else `pg_trgm` similarity).\nClean and under the limit → *Post bill*. Anything a person can approve → *Approval* (Slack). Anything that cannot be posted at all → *needs review* (Slack).', 4),
  bp.node('Invoice id', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, [0, 0], { inputSource: 'passthrough' }),
  configNode(bp, [220, 0]),
  bp.sql('Claim invoice', [440, 0],
    `UPDATE invoices
SET status = 'processing', attempts = attempts + 1, claimed_at = now(), updated_at = now()
WHERE id = $1
  AND attempts < $2
  AND (status = 'received' OR (status = 'processing' AND claimed_at < now() - make_interval(mins => $3)))
RETURNING id, status, attempts;`,
    '={{ [Number($json.id), $json.maxAttempts, $json.leaseMinutes] }}',
    { notes: 'No row back = another run holds the lease, or there is nothing to do. The workflow then simply stops.' }),
  bp.sql('Load file', [880, 0],
    `SELECT i.id, f.file_name, f.sender, translate(encode(f.content, 'base64'), E'\\n', '') AS content_b64
FROM invoices i JOIN invoice_files f ON f.id = i.file_id
WHERE i.id = $1;`,
    '={{ [Number($json.id)] }}'),
  bp.node('To binary', 'n8n-nodes-base.convertToFile', 1.1, [1100, 0], {
    operation: 'toBinary', sourceProperty: 'content_b64', binaryPropertyName: 'data',
    options: { fileName: '={{ $json.file_name }}', mimeType: 'application/pdf' },
  }),
  bp.node('Read PDF text', 'n8n-nodes-base.extractFromFile', 1, [1320, 0], {
    operation: 'pdf', binaryPropertyName: 'data', options: {},
  }, { onError: 'continueRegularOutput', notes: 'A PDF without a usable text layer (a scan) is sent to Claude as a document instead.' }),
  bp.code('Build AI request', [1540, 0], code('build-ai-request.js')),
  bp.node('Claude: read invoice', 'n8n-nodes-base.httpRequest', 4.2, [1760, 0], {
    method: 'POST',
    url: "={{ $env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com' }}/v1/messages",
    authentication: 'predefinedCredentialType',
    nodeCredentialType: 'anthropicApi',
    sendHeaders: true,
    headerParameters: { parameters: [{ name: 'anthropic-version', value: '2023-06-01' }, { name: 'anthropic-beta', value: 'server-side-fallback-2026-07-01' }] },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify($json.aiRequest) }}',
    options: { timeout: 120000 },
  }, {
    credentials: CREDS.anthropic,
    retryOnFail: true, maxTries: 3, waitBetweenTries: 3000,
    notes: 'Three tries. If Claude is still down the run fails: the error workflow alerts and "Retry stuck invoices" picks the invoice up when its lease expires.',
  }),
  bp.code('Parse extraction', [1980, 0], code('parse-extraction.js')),
  bp.sql('Save extraction', [2200, 0],
    `WITH x AS (SELECT nullif($2::jsonb, 'null'::jsonb) AS e),
inv AS (
  UPDATE invoices i
  SET vendor_name = x.e ->> 'vendor_name', vendor_tax_id = x.e ->> 'vendor_tax_id',
      invoice_number = x.e ->> 'invoice_number',
      issue_date = (x.e ->> 'issue_date')::date, due_date = (x.e ->> 'due_date')::date,
      currency = x.e ->> 'currency', subtotal = (x.e ->> 'subtotal')::numeric,
      tax = (x.e ->> 'tax')::numeric, total = (x.e ->> 'total')::numeric,
      extraction = x.e, ai_model = $3, ai_tokens = coalesce(i.ai_tokens, 0) + $4, updated_at = now()
  FROM x
  WHERE i.id = $1 AND i.status = 'processing'
  RETURNING i.id
),
lines AS (
  SELECT * FROM jsonb_to_recordset(coalesce((SELECT e -> 'line_items' FROM x), '[]'::jsonb))
    AS l(line_no int, sku text, description text, quantity numeric, unit_price numeric, amount numeric)
),
removed AS (
  DELETE FROM invoice_lines d USING inv
  WHERE d.invoice_id = inv.id AND d.line_no > (SELECT count(*) FROM lines)
),
saved AS (
  INSERT INTO invoice_lines (invoice_id, line_no, sku, description, quantity, unit_price, amount)
  SELECT inv.id, l.line_no, l.sku, l.description, coalesce(l.quantity, 0), coalesce(l.unit_price, 0), coalesce(l.amount, 0)
  FROM inv, lines l
  ON CONFLICT (invoice_id, line_no) DO UPDATE
  SET sku = EXCLUDED.sku, description = EXCLUDED.description, quantity = EXCLUDED.quantity,
      unit_price = EXCLUDED.unit_price, amount = EXCLUDED.amount,
      catalog_id = NULL, match_method = NULL, match_score = NULL
  RETURNING 1
)
SELECT inv.id, (SELECT count(*) FROM saved) AS lines FROM inv;`,
    `={{ [$json.invoiceId, JSON.stringify($json.extraction), $json.model || ${CFG}.model, $json.aiTokens] }}`,
    { notes: 'Header and lines in one statement. Safe to repeat: lines are upserted by line number.' }),
  bp.sql('Match SKUs', [2420, 0],
    `WITH m AS (
  SELECT l.id,
         coalesce(exact.id, fuzzy.id) AS catalog_id,
         CASE WHEN exact.id IS NOT NULL THEN 'sku' WHEN fuzzy.id IS NOT NULL THEN 'description' ELSE 'none' END AS method,
         CASE WHEN exact.id IS NOT NULL THEN 1 ELSE fuzzy.score END AS score
  FROM invoice_lines l
  LEFT JOIN catalog exact
         ON exact.active AND exact.sku_norm = nullif(regexp_replace(upper(coalesce(l.sku, '')), '[^A-Z0-9]', '', 'g'), '')
  LEFT JOIN LATERAL (
    SELECT c.id, similarity(lower(c.description), lower(l.description)) AS score
    FROM catalog c
    WHERE c.active AND exact.id IS NULL
    ORDER BY lower(c.description) <-> lower(l.description)
    LIMIT 1
  ) fuzzy ON fuzzy.score >= $2::real
  WHERE l.invoice_id = $1
)
UPDATE invoice_lines l
SET catalog_id = m.catalog_id, match_method = m.method, match_score = m.score
FROM m LEFT JOIN catalog c ON c.id = m.catalog_id
WHERE l.id = m.id
RETURNING l.line_no, l.sku, l.description, l.quantity, l.unit_price, l.amount, l.match_method, l.match_score,
          c.sku AS catalog_sku, c.description AS catalog_description, c.unit_price AS catalog_unit_price;`,
    `={{ [$json.id, ${CFG}.matchThreshold] }}`,
    { alwaysOutputData: true, notes: 'Exact SKU first (ignoring case and punctuation), else the nearest catalog description by trigram distance (GiST index), accepted above MATCH_THRESHOLD.' }),
  bp.sql('Check vendor and duplicates', [2640, 0],
    `WITH me AS (SELECT * FROM invoices WHERE id = $1),
v AS (
  SELECT v.id, v.name, v.qbo_vendor_id
  FROM vendors v, me
  WHERE v.tax_id_norm = nullif(regexp_replace(upper(coalesce(me.vendor_tax_id, '')), '[^A-Z0-9]', '', 'g'), '')
     OR lower(v.name) = lower(btrim(me.vendor_name))
  ORDER BY (v.tax_id_norm = nullif(regexp_replace(upper(coalesce(me.vendor_tax_id, '')), '[^A-Z0-9]', '', 'g'), '')) DESC NULLS LAST
  LIMIT 1
),
upd AS (
  UPDATE invoices i SET vendor_id = (SELECT id FROM v) FROM me WHERE i.id = me.id
  RETURNING i.id, i.vendor_id, i.vendor_key, i.invoice_number_norm
)
SELECT upd.id,
       (SELECT row_to_json(v) FROM v) AS vendor,
       coalesce((SELECT json_agg(json_build_object('id', d.id, 'status', d.status, 'billId', d.bill_id) ORDER BY d.id)
                 FROM invoices d
                 WHERE d.id <> upd.id AND d.invoice_number_norm = upd.invoice_number_norm
                   AND (d.vendor_key = upd.vendor_key OR (upd.vendor_id IS NOT NULL AND d.vendor_id = upd.vendor_id))
                   AND d.status NOT IN ('rejected', 'dead')), '[]'::json) AS duplicates
FROM upd;`,
    `={{ [$('Save extraction').first().json.id] }}`,
    { executeOnce: true, notes: 'Runs after "Save extraction" committed, so of two copies processed at the same moment at least one sees the other.' }),
  bp.code('Decide route', [2860, 0], code('decide-route.js')),
  bp.sql('Save decision', [3080, 0],
    `UPDATE invoices
SET route = $2, issues = $3::jsonb,
    status = CASE $2 WHEN 'auto' THEN 'approved' WHEN 'approval' THEN 'awaiting_approval' ELSE 'needs_review' END,
    decided_by = CASE WHEN $2 = 'auto' THEN 'rule: auto-approve' END,
    decided_at = CASE WHEN $2 = 'auto' THEN now() END,
    done_at = CASE WHEN $2 = 'manual' THEN now() END,
    updated_at = now()
WHERE id = $1 AND status = 'processing'
RETURNING id, status, route;`,
    '={{ [$json.invoiceId, $json.route, JSON.stringify($json.issues)] }}'),
  switchOn(bp, 'Route', [3300, 0], '={{ $json.route }}', ['auto', 'approval', 'manual']),
  bp.run('Post the bill', [3540, -160], IDS.post, false),
  bp.run('Ask for approval', [3540, 0], IDS.approval, false, { notes: 'Does not wait: the approval run sits on its own Wait node until someone decides.' }),
  bp.code('Review message', [3540, 160], code('review-message.js')),
  slackPost(bp, 'Slack: needs review', [3760, 160], `={{ ${CFG}.slackWebhookUrl }}`, '={{ JSON.stringify($json.slack) }}'),

], [
  ['Invoice id', 'Config'],
  ['Config', 'Claim invoice'],
  ['Claim invoice', 'Load file'],
  ['Load file', 'To binary'],
  ['To binary', 'Read PDF text'],
  ['Read PDF text', 'Build AI request'],
  ['Build AI request', 'Claude: read invoice'],
  ['Claude: read invoice', 'Parse extraction'],
  ['Parse extraction', 'Save extraction'],
  ['Save extraction', 'Match SKUs'],
  ['Match SKUs', 'Check vendor and duplicates'],
  ['Check vendor and duplicates', 'Decide route'],
  ['Decide route', 'Save decision'],
  ['Save decision', 'Route'],
  ['Route', 'Post the bill', 0],
  ['Route', 'Ask for approval', 1],
  ['Route', 'Review message', 2],
  ['Review message', 'Slack: needs review'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 3. Approval: Slack message with Approve / Reject, then wait on this run's signed resume URL.
// =====================================================================================================
const ba = builder('approval');
const approval = workflow('approval', 'Invoices 3/6: approval (Slack, wait, remind, escalate)', [
  ba.note('About', [-40, -460], [2900, 210],
    '## Ask a person, then wait\nPosts the invoice and the reasons to Slack with **Approve** / **Reject** buttons that open this run\'s resume URL (signed by n8n per execution; any other token gets 401). The first decision wins: it is recorded with a conditional UPDATE, so any later click changes nothing (409).\nNo answer within `APPROVAL_REMIND_MINUTES` → reminder; after `APPROVAL_MAX_REMINDERS` → the escalation channel. Approve → *Post bill*. Reject → done.\nAlso callable: `POST /webhook/invoice-approval-request` `{"invoiceId": 7}` re-sends the request (runbook).', 5),
  ba.node('From Process invoice', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, [0, -80], { inputSource: 'passthrough' }),
  ba.webhook('Resend request', [0, 120], 'POST', 'invoice-approval-request', 'onReceived'),
  configNode(ba, [220, 20], [['invoiceId', 'number', '={{ Number($json.id ?? $json.body?.invoiceId) }}']]),
  ba.sql('Load invoice', [440, 20],
    `UPDATE invoices i
SET approval_url = $2, approval_requested_at = NULL, reminders = 0, escalated_at = NULL, updated_at = now()
FROM invoice_files f
WHERE i.id = $1 AND f.id = i.file_id AND i.status = 'awaiting_approval'
RETURNING i.id, i.vendor_name, i.invoice_number, i.issue_date::text AS issue_date, i.due_date::text AS due_date,
          i.currency, i.total, i.issues, f.file_name, f.sender, 'request' AS kind,
          coalesce((SELECT json_agg(json_build_object(
                      'line_no', l.line_no, 'sku', l.sku, 'description', l.description, 'quantity', l.quantity,
                      'unit_price', l.unit_price, 'amount', l.amount, 'match_method', l.match_method,
                      'match_score', l.match_score, 'catalog_sku', c.sku) ORDER BY l.line_no)
                    FROM invoice_lines l LEFT JOIN catalog c ON c.id = l.catalog_id
                    WHERE l.invoice_id = i.id), '[]'::json) AS lines;`,
    '={{ [$json.invoiceId, $execution.resumeUrl] }}',
    { notes: 'Stores this run\'s resume URL (the runbook uses it to approve by hand). No row = the invoice is not waiting for approval: stop.' }),
  ba.code('Approval message', [660, 20], code('approval-message.js')),
  slackPost(ba, 'Slack: approval request', [880, 20], '={{ $json.slackUrl }}', '={{ JSON.stringify($json.slack) }}'),
  ba.sql('Still waiting?', [1100, 20],
    `UPDATE invoices
SET approval_requested_at = coalesce(approval_requested_at, now())
WHERE id = $1 AND status = 'awaiting_approval'
RETURNING id, status;`,
    `={{ [${CFG}.invoiceId] }}`,
    { executeOnce: true, notes: 'No row = decided elsewhere (by hand, or in another run): stop waiting.' }),
  ba.node('Wait for decision', 'n8n-nodes-base.wait', 1.1, [1320, 20], {
    resume: 'webhook',
    httpMethod: 'GET',
    responseMode: 'responseNode',
    limitWaitTime: true,
    limitType: 'afterTimeInterval',
    resumeAmount: `={{ ${CFG}.remindAfterSeconds }}`,
    resumeUnit: 'seconds',
    options: {},
  }, { webhookId: uuid('wait/approval') }),
  ba.code('Read decision', [1540, 20], code('read-decision.js')),
  switchOn(ba, 'Decision', [1760, 20], '={{ $json.decision }}', ['approve', 'reject', 'invalid', 'timeout']),
  ba.sql('Record decision', [2000, -160],
    `WITH upd AS (
  UPDATE invoices
  SET status = CASE WHEN $2 = 'approve' THEN 'approved' ELSE 'rejected' END,
      decided_by = $3, decided_at = now(),
      reject_reason = CASE WHEN $2 = 'reject' THEN nullif($4, '') END,
      attempts = CASE WHEN $2 = 'approve' THEN 0 ELSE attempts END,
      done_at = CASE WHEN $2 = 'reject' THEN now() END,
      claimed_at = now(), updated_at = now()
  WHERE id = $1 AND status = 'awaiting_approval'
  RETURNING id, status
)
SELECT i.id, coalesce(u.status, i.status) AS status, u.id IS NOT NULL AS changed
FROM invoices i LEFT JOIN upd u ON u.id = i.id
WHERE i.id = $1;`,
    "={{ [$json.invoiceId, $json.decision, $json.decidedBy, $json.reason || ''] }}",
    { notes: 'The first decision wins: the UPDATE only matches while the invoice is still awaiting approval.' }),
  ba.ifNode('Recorded?', [2220, -160], all(condition('={{ $json.changed }}', 'true', '', 'boolean'))),
  ba.respond('200 Decision recorded', [2440, -260], 200,
    "={{ { ok: true, invoiceId: Number($json.id), status: $json.status, message: $json.status === 'approved' ? 'Approved. The bill is being posted to QuickBooks.' : 'Rejected. Nothing will be posted.' } }}"),
  ba.ifNode('Approved?', [2660, -260], all(condition('={{ $json.status }}', 'equals', 'approved'))),
  ba.run('Post the bill', [2880, -280], IDS.post, false),
  ba.respond('409 Already decided', [2440, -80], 409,
    "={{ { ok: false, invoiceId: Number($json.id), status: $json.status, message: 'This invoice was already decided (' + $json.status + '). Nothing changed.' } }}"),
  ba.respond('400 Unknown decision', [2000, 40], 400,
    "={{ { ok: false, message: 'Unknown decision: use decision=approve or decision=reject.' } }}"),
  ba.sql('Count reminder', [2000, 200],
    `UPDATE invoices
SET reminders = reminders + 1,
    escalated_at = CASE WHEN reminders + 1 > $2 THEN coalesce(escalated_at, now()) ELSE escalated_at END,
    updated_at = now()
WHERE id = $1 AND status = 'awaiting_approval'
RETURNING id, reminders, CASE WHEN reminders > $2 THEN 'escalation' ELSE 'reminder' END AS kind;`,
    `={{ [$json.invoiceId, ${CFG}.maxReminders] }}`),
  ba.code('Reminder message', [2220, 200], code('approval-message.js')),
  slackPost(ba, 'Slack: reminder', [2440, 200], '={{ $json.slackUrl }}', '={{ JSON.stringify($json.slack) }}'),
], [
  ['From Process invoice', 'Config'],
  ['Resend request', 'Config'],
  ['Config', 'Load invoice'],
  ['Load invoice', 'Approval message'],
  ['Approval message', 'Slack: approval request'],
  ['Slack: approval request', 'Still waiting?'],
  ['Still waiting?', 'Wait for decision'],
  ['Wait for decision', 'Read decision'],
  ['Read decision', 'Decision'],
  ['Decision', 'Record decision', 0],
  ['Decision', 'Record decision', 1],
  ['Decision', '400 Unknown decision', 2],
  ['Decision', 'Count reminder', 3],
  ['Record decision', 'Recorded?'],
  ['Recorded?', '200 Decision recorded', 0],
  ['Recorded?', '409 Already decided', 1],
  ['200 Decision recorded', 'Approved?'],
  ['Approved?', 'Post the bill', 0],
  ['400 Unknown decision', 'Still waiting?'],
  ['Count reminder', 'Reminder message'],
  ['Reminder message', 'Slack: reminder'],
  ['Slack: reminder', 'Still waiting?'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 4. Post bill: one approved invoice id in -> one QuickBooks bill, never two.
// =====================================================================================================
const bpb = builder('post');
const postBill = workflow('post', 'Invoices 4/6: post bill to QuickBooks', [
  bpb.note('About', [-40, -220], [1580, 170],
    '## Post one bill\nCalled for invoices approved by the rules (*Process invoice*) or by a person (*Approval*), and by *Retry* for postings that did not finish. **Claim** with a lease, build the QuickBooks bill, post it, store the bill id.\nIdempotent twice over: an invoice with a `bill_id` is never loaded again, and QuickBooks gets a stable `requestid` (`invoice-<id>`), so a retry after a crash between the POST and "Save bill" gets the first bill back instead of creating a second one.', 4),
  bpb.node('Invoice id', 'n8n-nodes-base.executeWorkflowTrigger', 1.1, [0, 0], { inputSource: 'passthrough' }),
  configNode(bpb, [220, 0]),
  bpb.sql('Claim for posting', [440, 0],
    `UPDATE invoices
SET status = 'posting', attempts = attempts + 1, claimed_at = now(), updated_at = now()
WHERE id = $1 AND bill_id IS NULL AND attempts < $2
  AND (status = 'approved' OR (status = 'posting' AND claimed_at < now() - make_interval(mins => $3)))
RETURNING id;`,
    '={{ [Number($json.id), $json.maxAttempts, $json.leaseMinutes] }}',
    { notes: 'No row back = already posted, not approved, or another run holds the lease. The workflow then simply stops.' }),
  bpb.sql('Load bill data', [660, 0],
    `SELECT i.id, i.vendor_name, i.invoice_number, i.issue_date::text AS issue_date, i.due_date::text AS due_date,
       i.currency, i.subtotal, i.tax, i.total, i.decided_by, v.qbo_vendor_id, f.file_name,
       coalesce((SELECT json_agg(json_build_object(
                   'line_no', l.line_no, 'sku', l.sku, 'description', l.description, 'quantity', l.quantity,
                   'unit_price', l.unit_price, 'amount', l.amount, 'qbo_item_id', c.qbo_item_id) ORDER BY l.line_no)
                 FROM invoice_lines l LEFT JOIN catalog c ON c.id = l.catalog_id
                 WHERE l.invoice_id = i.id), '[]'::json) AS lines
FROM invoices i
JOIN invoice_files f ON f.id = i.file_id
LEFT JOIN vendors v ON v.id = i.vendor_id
WHERE i.id = $1 AND i.status = 'posting' AND i.bill_id IS NULL;`,
    '={{ [Number($json.id)] }}',
    { notes: 'Guard 1: an invoice that already has a bill id returns nothing here, so it is never posted again.' }),
  bpb.code('Build bill', [880, 0], code('build-bill.js')),
  bpb.node('QuickBooks: create bill', 'n8n-nodes-base.httpRequest', 4.2, [1100, 0], {
    method: 'POST',
    url: `={{ ${CFG}.qboBaseUrl }}/v3/company/{{ ${CFG}.qboRealmId }}/bill`,
    authentication: 'genericCredentialType',
    genericAuthType: 'httpHeaderAuth',
    sendQuery: true,
    queryParameters: { parameters: [{ name: 'requestid', value: '={{ $json.requestId }}' }, { name: 'minorversion', value: '75' }] },
    sendHeaders: true,
    headerParameters: { parameters: [{ name: 'Accept', value: 'application/json' }] },
    sendBody: true,
    specifyBody: 'json',
    jsonBody: '={{ JSON.stringify($json.bill) }}',
    options: { timeout: 30000 },
  }, {
    credentials: CREDS.qbo,
    retryOnFail: true, maxTries: 3, waitBetweenTries: 2000,
    notes: 'Guard 2: requestid = invoice-<id>. QuickBooks answers a repeated requestid with the first bill, so a retry after a crash between this call and "Save bill" does not double-post.',
  }),
  bpb.sql('Save bill', [1320, 0],
    `UPDATE invoices
SET status = 'posted', bill_id = $2, posted_at = now(), done_at = now(), updated_at = now()
WHERE id = $1 AND status = 'posting'
RETURNING id, bill_id;`,
    "={{ [$('Build bill').item.json.invoiceId, String($json.Bill.Id)] }}"),
], [
  ['Invoice id', 'Config'],
  ['Config', 'Claim for posting'],
  ['Claim for posting', 'Load bill data'],
  ['Load bill data', 'Build bill'],
  ['Build bill', 'QuickBooks: create bill'],
  ['QuickBooks: create bill', 'Save bill'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 5. Retry: every 10 minutes (or on demand) re-run invoices whose lease expired; give up after N attempts.
// =====================================================================================================
const br = builder('retry');
const stuckSince = `make_interval(secs => $2)`;
const retry = workflow('retry', 'Invoices 5/6: retry stuck invoices', [
  br.note('About', [-40, -320], [2900, 160],
    '## Retry stuck invoices\nRuns every 10 minutes, or on demand: `POST /webhook/invoice-retry` with `{"olderThanSeconds": 0}`.\nInvoices past the attempt limit are marked **dead** and posted to Slack. The rest are re-run one at a time where they stopped: reading (*Process invoice*) or posting (*Post bill*). Approval requests that never reached Slack are sent again.', 6),
  br.node('Every 10 minutes', 'n8n-nodes-base.scheduleTrigger', 1.2, [0, -80], {
    rule: { interval: [{ field: 'minutes', minutesInterval: 10 }] },
  }),
  br.webhook('Replay request', [0, 120], 'POST', 'invoice-retry', 'lastNode'),
  configNode(br, [220, 20], [['olderThanSeconds', 'number', '={{ Number($json.body?.olderThanSeconds ?? Number($env.LEASE_MINUTES || 10) * 60) }}']]),
  br.sql('Give up on invoices', [440, 20],
    `UPDATE invoices SET status = 'dead', done_at = now(), updated_at = now()
WHERE status IN ('received', 'processing', 'approved', 'posting') AND attempts >= $1
  AND (claimed_at IS NULL OR claimed_at < now() - ${stuckSince})
RETURNING id, vendor_name, invoice_number, attempts;`,
    '={{ [$json.maxAttempts, $json.olderThanSeconds] }}',
    { alwaysOutputData: true }),
  br.ifNode('Any dead?', [660, 20], all(condition('={{ $json.id }}', 'notEmpty'))),
  br.code('Dead-invoice message', [880, -100], [
    '// One Slack message listing every invoice the workflow gave up on.',
    'const dead = $input.all().map((i) => i.json);',
    "const list = dead.map((d) => `#${d.id} ${[d.vendor_name, d.invoice_number].filter(Boolean).join(' ') || '(not read)'} (${d.attempts} attempts)`).join('\\n');",
    'return [{ json: { text: `Gave up on ${dead.length} invoice(s) after repeated failures. Please handle them by hand (docs/runbook.md):\\n${list}` } }];',
  ].join('\n')),
  slackPost(br, 'Slack: dead invoices', [1100, -100], `={{ ${CFG}.slackWebhookUrl }}`, '={{ JSON.stringify({ text: $json.text }) }}'),
  br.sql('Find stuck reads', [1320, 20],
    `SELECT id FROM invoices
WHERE attempts < $1
  AND ((status = 'received' AND updated_at < now() - ${stuckSince})
    OR (status = 'processing' AND claimed_at < now() - ${stuckSince}))
ORDER BY id
LIMIT 50;`,
    `={{ [${CFG}.maxAttempts, ${CFG}.olderThanSeconds] }}`,
    { executeOnce: true, alwaysOutputData: true }),
  br.ifNode('Any to read?', [1540, 20], all(condition('={{ $json.id }}', 'notEmpty'))),
  br.run('Re-run Process invoice', [1760, -80], IDS.process, true,
    { onError: 'continueRegularOutput', notes: 'One invoice at a time; a failure does not stop the others.' }),
  br.sql('Find stuck postings', [1980, 20],
    `SELECT id FROM invoices
WHERE attempts < $1 AND bill_id IS NULL
  AND ((status = 'approved' AND updated_at < now() - ${stuckSince})
    OR (status = 'posting' AND claimed_at < now() - ${stuckSince}))
ORDER BY id
LIMIT 50;`,
    `={{ [${CFG}.maxAttempts, ${CFG}.olderThanSeconds] }}`,
    { executeOnce: true, alwaysOutputData: true }),
  br.ifNode('Any to post?', [2200, 20], all(condition('={{ $json.id }}', 'notEmpty'))),
  br.run('Re-run Post bill', [2420, -80], IDS.post, true,
    { onError: 'continueRegularOutput', notes: 'Safe to repeat: see the guards in Post bill.' }),
  br.sql('Find lost approval requests', [2640, 20],
    `SELECT id FROM invoices
WHERE status = 'awaiting_approval' AND approval_requested_at IS NULL
  AND updated_at < now() - make_interval(secs => $1)
ORDER BY id
LIMIT 50;`,
    `={{ [${CFG}.olderThanSeconds] }}`,
    { executeOnce: true, alwaysOutputData: true }),
  br.ifNode('Any lost?', [2860, 20], all(condition('={{ $json.id }}', 'notEmpty'))),
  br.run('Ask for approval again', [3080, -80], IDS.approval, false),
  br.code('Summary', [3300, 20], [
    '// What this run did (the reply to the replay webhook).',
    "const ids = (node) => $(node).all().filter((i) => i.json.id).map((i) => Number(i.json.id));",
    'return [{ json: {',
    "  retried: [...ids('Find stuck reads'), ...ids('Find stuck postings')].sort((a, b) => a - b),",
    "  gaveUp: ids('Give up on invoices'),",
    "  approvalsResent: ids('Find lost approval requests'),",
    '} }];',
  ].join('\n'), { executeOnce: true }),
], [
  ['Every 10 minutes', 'Config'],
  ['Replay request', 'Config'],
  ['Config', 'Give up on invoices'],
  ['Give up on invoices', 'Any dead?'],
  ['Any dead?', 'Dead-invoice message', 0],
  ['Any dead?', 'Find stuck reads', 1],
  ['Dead-invoice message', 'Slack: dead invoices'],
  ['Slack: dead invoices', 'Find stuck reads'],
  ['Find stuck reads', 'Any to read?'],
  ['Any to read?', 'Re-run Process invoice', 0],
  ['Any to read?', 'Find stuck postings', 1],
  ['Re-run Process invoice', 'Find stuck postings'],
  ['Find stuck postings', 'Any to post?'],
  ['Any to post?', 'Re-run Post bill', 0],
  ['Any to post?', 'Find lost approval requests', 1],
  ['Re-run Post bill', 'Find lost approval requests'],
  ['Find lost approval requests', 'Any lost?'],
  ['Any lost?', 'Ask for approval again', 0],
  ['Any lost?', 'Summary', 1],
  ['Ask for approval again', 'Summary'],
], { errorWorkflow: IDS.error });

// =====================================================================================================
// 6. Error alert: any failure in the workflows above -> Slack + a row in workflow_errors.
// =====================================================================================================
const be = builder('error');
const errorAlert = workflow('error', 'Invoices 6/6: error alert', [
  be.note('About', [-40, -200], [900, 130],
    '## Error alert\nCalled by n8n when any invoice workflow fails. Logs the failure to `workflow_errors` and posts it to Slack with a link to the failed run. The invoice itself is retried by *Retry stuck invoices* when its lease expires.', 3),
  be.node('On workflow error', 'n8n-nodes-base.errorTrigger', 1, [0, 0], {}),
  be.code('Format alert', [220, 0], [
    "// Turns n8n's error data into one Slack line with a link to the failed run.",
    'const e = $input.first().json;',
    "const node = e.execution?.lastNodeExecuted || e.trigger?.node?.name || 'unknown node';",
    "const message = (e.execution?.error?.message || e.trigger?.error?.message || 'unknown error').slice(0, 500);",
    "const link = e.execution?.url ? `<${e.execution.url}|open the run>` : 'no run link';",
    'return [{ json: {',
    "  workflow: e.workflow?.name || 'unknown workflow',",
    '  node,',
    '  message,',
    "  executionId: String(e.execution?.id ?? ''),",
    "  text: `${e.workflow?.name || 'A workflow'} failed at \"${node}\": ${message} (${link})`,",
    "  slackWebhookUrl: $env.SLACK_WEBHOOK_URL || '',",
    '} }];',
  ].join('\n')),
  be.sql('Log error', [440, 0],
    'INSERT INTO workflow_errors (workflow, node, message, execution_id) VALUES ($1, $2, $3, $4);',
    '={{ [$json.workflow, $json.node, $json.message, $json.executionId] }}',
    { onError: 'continueRegularOutput' }),
  slackPost(be, 'Slack: alert ops', [660, 0], "={{ $('Format alert').item.json.slackWebhookUrl }}", "={{ JSON.stringify({ text: $('Format alert').item.json.text }) }}"),
], [
  ['On workflow error', 'Format alert'],
  ['Format alert', 'Log error'],
  ['Log error', 'Slack: alert ops'],
]);

// =====================================================================================================
// Canvas layout: node positions and the coloured section boxes behind them (sticky notes sized to their nodes).
// Rows of a few nodes wrap ~420 px lower; branches stack vertically inside their section; boxes never overlap.
// =====================================================================================================
const LAYOUT = {
  intake: {
    about: [640, -130, 800],
    nodes: {
      'Invoice inbox': [0, 0], 'Normalize upload': [200, 0], 'Any PDF?': [400, 0],
      'Save file once': [0, 420], 'Summarize intake': [200, 420], Respond: [400, 420], 'New invoices': [600, 420], 'Start processing': [800, 420],
      '422 Invalid': [1100, 420],
    },
    sections: [
      ['1 · Check the upload', 5, 'Header secret; PDF by its bytes, not its name', ['Invoice inbox', 'Normalize upload', 'Any PDF?']],
      ['2 · Store once, answer, hand over', 4, 'SHA-256 unique key; processing runs async', ['Save file once', 'Summarize intake', 'Respond', 'New invoices', 'Start processing']],
      ['Rejected', 3, 'Nothing stored', ['422 Invalid']],
    ],
  },
  process: {
    about: [-60, 800, 820],
    nodes: {
      'Invoice id': [0, 0], Config: [200, 0], 'Claim invoice': [400, 0],
      'Load file': [700, 0], 'To binary': [900, 0], 'Read PDF text': [1100, 0],
      'Build AI request': [1400, 0], 'Claude: read invoice': [1600, 0], 'Parse extraction': [1800, 0],
      'Save extraction': [0, 560], 'Match SKUs': [200, 560], 'Check vendor and duplicates': [400, 560], 'Decide route': [600, 560],
      'Save decision': [900, 560], Route: [1100, 560],
      'Post the bill': [1300, 400], 'Ask for approval': [1300, 560], 'Review message': [1300, 720], 'Slack: needs review': [1500, 720],
    },
    sections: [
      ['1 · Claim the invoice', 5, 'Conditional UPDATE with a lease; no row = stop', ['Invoice id', 'Config', 'Claim invoice']],
      ['2 · Read the PDF', 7, 'Text layer; scans go to Claude as a document', ['Load file', 'To binary', 'Read PDF text']],
      ['3 · Claude transcribes', 6, 'JSON that must match the invoice schema', ['Build AI request', 'Claude: read invoice', 'Parse extraction']],
      ['4 · SKU match and checks: code decides', 4, 'Exact SKU, else pg_trgm; cents, dates, vendor, duplicates', ['Save extraction', 'Match SKUs', 'Check vendor and duplicates', 'Decide route']],
      ['5 · Route', 3, 'Post, ask a person, or needs review', ['Save decision', 'Route', 'Post the bill', 'Ask for approval', 'Review message', 'Slack: needs review']],
    ],
  },
  approval: {
    about: [1160, 800, 820],
    nodes: {
      'From Process invoice': [0, -100], 'Resend request': [0, 100], Config: [220, 0],
      'Load invoice': [520, 0], 'Approval message': [720, 0], 'Slack: approval request': [920, 0],
      'Still waiting?': [1220, 0], 'Wait for decision': [1420, 0], 'Read decision': [1620, 0], Decision: [1820, 0], '400 Unknown decision': [1820, 200],
      'Record decision': [0, 560], 'Recorded?': [200, 560], '200 Decision recorded': [400, 520], 'Approved?': [600, 520], 'Post the bill': [800, 520], '409 Already decided': [400, 700],
      'Count reminder': [1220, 600], 'Reminder message': [1420, 600], 'Slack: reminder': [1620, 600],
    },
    sections: [
      ['Triggers', 7, 'From Process invoice, or a re-send', ['From Process invoice', 'Resend request', 'Config']],
      ['1 · Ask in Slack', 5, 'Buttons open this run\'s signed resume URL', ['Load invoice', 'Approval message', 'Slack: approval request']],
      ['2 · Wait for a click', 6, 'Approve, reject, or time out', ['Still waiting?', 'Wait for decision', 'Read decision', 'Decision', '400 Unknown decision']],
      ['3 · Record it: the first decision wins', 4, 'Conditional UPDATE; later clicks get 409', ['Record decision', 'Recorded?', '200 Decision recorded', 'Approved?', 'Post the bill', '409 Already decided']],
      ['4 · No answer: remind, then escalate', 3, 'Then back to waiting', ['Count reminder', 'Reminder message', 'Slack: reminder']],
    ],
  },
  post: {
    about: [440, 290, 800],
    nodes: {
      'Invoice id': [0, 0], Config: [200, 0], 'Claim for posting': [400, 0],
      'Load bill data': [700, 0], 'Build bill': [900, 0],
      'QuickBooks: create bill': [0, 420], 'Save bill': [200, 420],
    },
    sections: [
      ['1 · Claim the posting', 5, 'Only approved invoices without a bill id', ['Invoice id', 'Config', 'Claim for posting']],
      ['2 · Build the bill', 6, 'Item lines, expense lines, tax line', ['Load bill data', 'Build bill']],
      ['3 · Post once', 4, 'Stable requestid: a retry gets the same bill', ['QuickBooks: create bill', 'Save bill']],
    ],
  },
  retry: {
    about: [1340, 320, 640],
    nodes: {
      'Every 10 minutes': [0, -100], 'Replay request': [0, 100], Config: [220, 0],
      'Give up on invoices': [520, 0], 'Any dead?': [720, 0], 'Dead-invoice message': [920, -100], 'Slack: dead invoices': [1120, -100],
      'Find stuck reads': [1420, 0], 'Any to read?': [1620, 0], 'Re-run Process invoice': [1820, -100],
      'Find stuck postings': [0, 520], 'Any to post?': [200, 520], 'Re-run Post bill': [400, 420],
      'Find lost approval requests': [700, 520], 'Any lost?': [900, 520], 'Ask for approval again': [1100, 420], Summary: [1100, 620],
    },
    sections: [
      ['Triggers', 7, 'Schedule, or on demand', ['Every 10 minutes', 'Replay request', 'Config']],
      ['1 · Give up after N attempts', 3, 'Marked dead and listed in Slack', ['Give up on invoices', 'Any dead?', 'Dead-invoice message', 'Slack: dead invoices']],
      ['2 · Re-run stuck reads', 5, 'Expired leases, one at a time', ['Find stuck reads', 'Any to read?', 'Re-run Process invoice']],
      ['3 · Re-run stuck postings', 4, 'Safe: the bill is never posted twice', ['Find stuck postings', 'Any to post?', 'Re-run Post bill']],
      ['4 · Re-send lost approval requests', 6, 'Slack never got them', ['Find lost approval requests', 'Any lost?', 'Ask for approval again', 'Summary']],
    ],
  },
  error: {
    about: [-60, 240, 820],
    nodes: { 'On workflow error': [0, 0], 'Format alert': [200, 0], 'Log error': [400, 0], 'Slack: alert ops': [600, 0] },
    sections: [['Log and alert', 3, 'workflow_errors table + Slack with a link to the run', ['On workflow error', 'Format alert', 'Log error', 'Slack: alert ops']]],
  },
};

for (const [key, wf] of Object.entries({ intake, process: processInvoice, approval, post: postBill, retry, error: errorAlert })) {
  const L = LAYOUT[key];
  const b = builder(`${key}-layout`);
  for (const n of wf.nodes) {
    if (n.name === 'About') continue;
    if (!L.nodes[n.name]) throw new Error(`no layout position for "${n.name}" in ${key}`);
    n.position = L.nodes[n.name];
  }
  const about = wf.nodes.find((n) => n.name === 'About');
  about.position = [L.about[0], L.about[1]];
  about.parameters = { ...about.parameters, width: L.about[2], height: 220, color: 7 };
  const boxes = L.sections.map(([title, color, sub, members]) => {
    const pts = members.map((m) => L.nodes[m]);
    const minX = Math.min(...pts.map((p) => p[0])), maxX = Math.max(...pts.map((p) => p[0]));
    const minY = Math.min(...pts.map((p) => p[1])), maxY = Math.max(...pts.map((p) => p[1]));
    return b.note(title, [minX - 60, minY - 130], [maxX - minX + 220, maxY - minY + 290], `## ${title}\n${sub}`, color);
  });
  wf.nodes = [...boxes, ...wf.nodes];
}

mkdirSync(join(root, 'workflows'), { recursive: true });
const files = [
  ['1-intake.json', intake],
  ['2-process-invoice.json', processInvoice],
  ['3-approval.json', approval],
  ['4-post-bill.json', postBill],
  ['5-retry-stuck-invoices.json', retry],
  ['6-error-alert.json', errorAlert],
];
for (const [file, wf] of files) writeFileSync(join(root, 'workflows', file), JSON.stringify(wf, null, 2) + '\n');
console.log(`built ${files.length} workflows in workflows/`);
