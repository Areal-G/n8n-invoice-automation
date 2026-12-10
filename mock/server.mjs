// Stand-ins for Claude, QuickBooks Online and Slack, so the workflows run (and their tests pass) with no accounts.
// Every request is recorded: GET /__calls lists them, DELETE /__calls clears calls, bills and faults.
// GET /__bills lists the bills "QuickBooks" holds. PUT /__faults {"qbo": 3} makes the next 3 QuickBooks calls fail.
// Plain Node, no packages.
import http from 'node:http';

const PORT = Number(process.env.PORT || 4011);
const calls = [];
let bills = [];
const byRequestId = new Map(); // QuickBooks requestid -> the response it got (QBO replays it for a repeated id)
let faults = { qbo: 0, claude: 0, slack: 0 };
let nextBillId = 1001;

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({ _raw: raw }); }
    });
  });
}

// A rough, predictable "Claude": reads the invoice text with regular expressions and answers in the same shape as
// the real Messages API with structured outputs (one text block holding JSON that matches output_config.format).
// It reads only what the text says: no arithmetic, no corrections, so the workflow's checks have something to catch.
export function fakeExtract(text) {
  const rows = text.split('\n').map((s) => s.trim()).filter(Boolean);
  const get = (re) => text.match(re)?.[1]?.trim() ?? null;
  const money = (s) => (s == null ? null : Number(String(s).replace(/,/g, '')));
  const start = rows.findIndex((r) => /^SKU Description Qty/i.test(r));
  const end = rows.findIndex((r) => /^Subtotal:/i.test(r));
  const items = start >= 0 ? rows.slice(start + 1, end >= 0 ? end : undefined) : [];
  const line_items = items
    .map((r) => r.match(/^(\S+) (.+) (\d+(?:\.\d+)?) ([\d,]+\.\d{2,4}) (-?[\d,]+\.\d{2})$/))
    .filter(Boolean)
    .map((m) => ({ sku: m[1] === '-' ? null : m[1], description: m[2], quantity: Number(m[3]), unit_price: money(m[4]), amount: money(m[5]) }));
  return {
    vendor_name: rows[0] ?? null,
    vendor_tax_id: get(/Tax ID:\s*([A-Z0-9-]+)/i),
    invoice_number: get(/Invoice number:\s*(\S+)/i),
    issue_date: get(/Invoice date:\s*(\S+)/i),
    due_date: get(/Due date:\s*(\S+)/i),
    currency: get(/Currency:\s*([A-Z]{3})/),
    line_items,
    subtotal: money(get(/Subtotal:\s*(-?[\d,]+\.\d{2})/i)),
    tax: money(get(/Sales tax[^:\n]*:\s*(-?[\d,]+\.\d{2})/i)),
    total: money(get(/Total due[^:\n]*:\s*(-?[\d,]+\.\d{2})/i)),
  };
}

const userText = (messages) => {
  const c = messages?.[0]?.content;
  if (typeof c === 'string') return c;
  return (c || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
};

function qboFault(res, status, type, message) {
  return send(res, status, { Fault: { Error: [{ Message: message, Detail: message, code: String(status === 400 ? 2020 : status) }], type }, time: new Date().toISOString() });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req);

  if (url.pathname === '/__calls') {
    if (req.method === 'DELETE') {
      calls.length = 0; bills = []; byRequestId.clear(); faults = { qbo: 0, claude: 0, slack: 0 }; nextBillId = 1001;
      return send(res, 200, { ok: true });
    }
    return send(res, 200, calls);
  }
  if (url.pathname === '/__bills') return send(res, 200, bills);
  if (url.pathname === '/__faults') {
    if (req.method === 'PUT') faults = { ...faults, ...body };
    return send(res, 200, faults);
  }
  if (url.pathname === '/health') return send(res, 200, { ok: true });

  calls.push({
    method: req.method,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    headers: { authorization: req.headers.authorization ? 'set' : 'missing', 'x-api-key': req.headers['x-api-key'] ? 'set' : 'missing' },
    body,
    at: new Date().toISOString(),
  });

  // Pass-through to the real Claude API (scripts/eval-samples.mjs with docker-compose.eval-real.yml):
  // ANTHROPIC_BASE_URL=http://mock-apis:4011/real. Forwarded unchanged; status and token usage are recorded.
  if (req.method === 'POST' && url.pathname === '/real/v1/messages') {
    const headers = { 'content-type': 'application/json', 'x-api-key': req.headers['x-api-key'] || '', 'anthropic-version': req.headers['anthropic-version'] || '2023-06-01' };
    if (req.headers['anthropic-beta']) headers['anthropic-beta'] = req.headers['anthropic-beta'];
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers, body: JSON.stringify(body) });
    const answer = await r.json();
    Object.assign(calls.at(-1), { status: r.status, usage: answer.usage, error: answer.error?.message });
    return send(res, r.status, answer);
  }

  // Claude Messages API
  if (req.method === 'POST' && url.pathname === '/v1/messages') {
    if (!req.headers['x-api-key']) return send(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'x-api-key header is required' } });
    const text = userText(body.messages);
    if (faults.claude > 0 || text.includes('FORCE_AI_ERROR')) {
      if (faults.claude > 0) faults.claude--;
      return send(res, 529, { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    }
    // Like the real API for current models: sampling parameters and forced tool use are refused.
    for (const k of ['temperature', 'top_p', 'top_k']) {
      if (k in body) return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: `\`${k}\` is deprecated for this model.` } });
    }
    if (['any', 'tool'].includes(body.tool_choice?.type)) return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'tool_choice: type "tool" and "any" are not supported for this model.' } });
    if (body.output_config?.format?.type !== 'json_schema') return send(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'mock expects output_config.format (json_schema)' } });
    const usage = { input_tokens: 900 + Math.round(text.length / 4), output_tokens: 380 };
    if (text.includes('FORCE_AI_NO_JSON')) {
      return send(res, 200, { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: 'I cannot read this document.' }], stop_reason: 'end_turn', usage });
    }
    // A scanned PDF arrives as a document block: the mock cannot read it and returns empty fields.
    const input = text.includes('<invoice_text>') ? fakeExtract(text.split('<invoice_text>')[1].split('</invoice_text>')[0]) : { line_items: [] };
    return send(res, 200, {
      id: 'msg_mock', type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: JSON.stringify(input) }],
      stop_reason: 'end_turn', usage,
    });
  }

  // QuickBooks Online: create a bill. A repeated ?requestid= gets the first answer back and creates nothing,
  // which is how QBO makes retried writes safe.
  const billPath = url.pathname.match(/^\/v3\/company\/([^/]+)\/bill$/);
  if (req.method === 'POST' && billPath) {
    if (!req.headers.authorization?.startsWith('Bearer ')) return qboFault(res, 401, 'AUTHENTICATION', 'AuthenticationFailed');
    if (faults.qbo > 0) {
      faults.qbo--;
      return qboFault(res, 503, 'SystemFault', 'Service unavailable (forced by the mock)');
    }
    const requestId = url.searchParams.get('requestid');
    if (requestId && byRequestId.has(requestId)) return send(res, 200, byRequestId.get(requestId));
    if (!body.VendorRef?.value) return qboFault(res, 400, 'ValidationFault', 'Required param missing: VendorRef');
    if (!Array.isArray(body.Line) || !body.Line.length) return qboFault(res, 400, 'ValidationFault', 'Required param missing: Line');
    for (const l of body.Line) {
      if (!Number.isFinite(l.Amount)) return qboFault(res, 400, 'ValidationFault', 'Line.Amount is not a number');
      if (!['ItemBasedExpenseLineDetail', 'AccountBasedExpenseLineDetail'].includes(l.DetailType)) return qboFault(res, 400, 'ValidationFault', `Unsupported DetailType ${l.DetailType}`);
      if (l.DetailType === 'ItemBasedExpenseLineDetail' && !l.ItemBasedExpenseLineDetail?.ItemRef?.value) return qboFault(res, 400, 'ValidationFault', 'ItemRef missing');
      if (l.DetailType === 'AccountBasedExpenseLineDetail' && !l.AccountBasedExpenseLineDetail?.AccountRef?.value) return qboFault(res, 400, 'ValidationFault', 'AccountRef missing');
    }
    if (body.DocNumber && body.DocNumber.length > 21) return qboFault(res, 400, 'ValidationFault', 'DocNumber is longer than 21 characters');
    const bill = {
      ...body,
      Id: String(nextBillId++),
      SyncToken: '0',
      TotalAmt: Math.round(body.Line.reduce((s, l) => s + l.Amount * 100, 0)) / 100,
      Balance: Math.round(body.Line.reduce((s, l) => s + l.Amount * 100, 0)) / 100,
      MetaData: { CreateTime: new Date().toISOString() },
    };
    bills.push({ realmId: billPath[1], requestId, bill });
    const answer = { Bill: bill, time: new Date().toISOString() };
    if (requestId) byRequestId.set(requestId, answer);
    return send(res, 200, answer);
  }

  // Slack incoming webhook
  if (req.method === 'POST' && url.pathname.startsWith('/slack/')) {
    if (faults.slack > 0) {
      faults.slack--;
      res.writeHead(500, { 'content-type': 'text/plain' });
      return res.end('internal_error');
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('ok');
  }

  send(res, 404, { error: `mock has no route for ${req.method} ${url.pathname}` });
});

if (process.argv[1]?.endsWith('server.mjs')) server.listen(PORT, () => console.log(`mock APIs listening on :${PORT}`));
