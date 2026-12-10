// n8n Code node "Read decision" (run once for all items).
// Runs right after "Wait for decision" resumes, for one of two reasons:
//   - someone opened the resume URL: the item is the request ({ query, headers, ... }); n8n already checked the
//     signature, so only the decision itself is read here (approve | reject; anything else is "invalid")
//   - the wait timed out: the item is what went into the Wait node (no request), so it is a "timeout"
// decided_by comes from the optional ?by= parameter (the runbook's manual approval sets it); a plain Slack click
// is recorded as "slack link".
const inv = $('Load invoice').first().json;
const j = $input.first().json;
const isRequest = j && typeof j.query === 'object' && j.headers && typeof j.headers === 'object';

let decision = 'timeout';
let decidedBy = null;
let reason = null;
if (isRequest) {
  const q = j.query || {};
  const d = String(q.decision || '').toLowerCase();
  decision = d === 'approve' || d === 'reject' ? d : 'invalid';
  const by = String(q.by || '').replace(/[^\w @.+-]/g, '').trim().slice(0, 80);
  decidedBy = by ? `${by} (link)` : 'slack link';
  reason = String(q.reason || '').replace(/\s+/g, ' ').trim().slice(0, 500) || null;
}

return [{ json: { invoiceId: Number(inv.id), decision, decidedBy, reason } }];
