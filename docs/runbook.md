# Runbook

All SQL below runs in the invoices database:

```sh
docker compose exec postgres psql -U n8n invoices
```

Replays and re-sent requests need the webhook secret:

```sh
export SECRET=...   # INVOICE_WEBHOOK_SECRET from .env
export N8N=http://localhost:5679
```

## What each Slack message means

| Message | Meaning | What to do |
|---|---|---|
| **Invoice needs approval** | The invoice was read and could be posted, but at least one check failed (the reasons are listed). | Open the PDF if needed, then press **Approve and post** or **Reject**. The first decision wins. |
| **Reminder: invoice still waiting for approval (n)** | No decision after `APPROVAL_REMIND_MINUTES`. | Same buttons as the first message; both still work. |
| **Escalation: no decision after n reminder(s)** | Sent to the escalation channel after `APPROVAL_MAX_REMINDERS` reminders, and again every interval after that. | Decide, or tell the approvers to. |
| **Invoice #n needs review** | Cannot be posted at all: unreadable, a required field missing, or the vendor is not mapped to QuickBooks. | See [Needs review](#needs-review). |
| **Invoices n/6: ... failed at "node": message** | A run failed after its retries (Claude, QuickBooks, Slack or the database was down). The invoice keeps its status and is retried when its lease expires (default 10 minutes). | Usually nothing. If it repeats, open the run link and check the service. See [Replay](#replay). |
| **Gave up on n invoice(s) after repeated failures** | `MAX_ATTEMPTS` claims failed; the invoices are now `dead`. | Find the cause in `workflow_errors`, fix it, then [revive](#revive-a-dead-invoice). |

## Replay

The retry workflow runs every 10 minutes and only touches invoices whose lease expired. To run it now:

```sh
curl -s -X POST "$N8N/webhook/invoice-retry" -H "X-Webhook-Secret: $SECRET" \
     -H 'content-type: application/json' -d '{"olderThanSeconds": 0}'
# {"retried":[12,15],"gaveUp":[],"approvalsResent":[]}
```

`olderThanSeconds: 0` selects every unfinished invoice, but each run still has to claim its invoice: an invoice
whose lease is fresh (another run is working on it) is skipped by the claim, not processed twice. Replaying is
always safe:

- a posted invoice is never loaded again (`bill_id` is set);
- a posting that crashed after QuickBooks accepted it gets the same bill back (`requestid=invoice-<id>`);
- an approval decision cannot be made twice.

To force one invoice through immediately, expire its lease first:

```sql
UPDATE invoices SET claimed_at = now() - interval '1 hour' WHERE id = 12;
```

## Approve or reject by hand

From the stored resume URL of the waiting approval run (the same URL as the Slack buttons):

```sql
SELECT id, vendor_name, invoice_number, total, why, waiting_for, approval_url FROM approval_queue;
```

```sh
curl "<approval_url>&decision=approve&by=Dana"
curl "<approval_url>&decision=reject&by=Dana&reason=Wrong%20price"
```

`by` is recorded in `decided_by` as `Dana (link)`. It is not authenticated: the signed link is the credential.

If the approval run is gone (the Slack message was lost, or n8n's data was reset), send a new request; it starts
a new run with a new link and resets the reminder count:

```sh
curl -s -X POST "$N8N/webhook/invoice-approval-request" -H "X-Webhook-Secret: $SECRET" \
     -H 'content-type: application/json' -d '{"invoiceId": 12}'
```

Old links of earlier runs then answer 409 once a decision is made. As a last resort, decide in SQL and let the
retry workflow post it:

```sql
UPDATE invoices SET status = 'approved', decided_by = 'Dana (sql)', decided_at = now(), attempts = 0, updated_at = now()
WHERE id = 12 AND status = 'awaiting_approval';
```

## Needs review

Unknown vendor: map it, then send the invoice through again.

```sql
INSERT INTO vendors (name, tax_id, qbo_vendor_id) VALUES ('Coastal Janitorial Supply', '54-9012876', '60');
UPDATE invoices SET status = 'received', attempts = 0, route = NULL, issues = '[]', done_at = NULL, updated_at = now() - interval '1 hour'
WHERE id = 6 AND status = 'needs_review';
```

Then [replay](#replay). The invoice is read again (one more model call).

Unreadable or missing fields: enter the bill in QuickBooks by hand, then close the row so it does not show up as open:

```sql
UPDATE invoices SET status = 'rejected', decided_by = 'Dana (entered by hand)', reject_reason = 'entered in QuickBooks by hand',
       decided_at = now(), done_at = now() WHERE id = 7;
```

## Revive a dead invoice

```sql
SELECT * FROM workflow_errors ORDER BY id DESC LIMIT 20;      -- why it failed
SELECT * FROM invoice_events WHERE invoice_id = 9 ORDER BY id; -- what it went through
UPDATE invoices
SET status = CASE WHEN extraction IS NULL OR route IS NULL THEN 'received' ELSE 'approved' END,
    attempts = 0, updated_at = now() - interval '1 hour'
WHERE id = 9 AND status = 'dead' AND bill_id IS NULL;
```

`received` reads it again; `approved` only posts it (use that only if it had been approved before it died).

## Useful SQL

```sql
-- Today at a glance
SELECT * FROM invoice_pipeline_daily LIMIT 7;

-- Everything not finished, oldest first
SELECT id, status, attempts, vendor_name, invoice_number, total, claimed_at, updated_at
FROM invoices WHERE status NOT IN ('posted', 'rejected', 'needs_review', 'dead') ORDER BY received_at;

-- Why invoices go to a person (tune the rules with this)
SELECT x ->> 'code' AS reason, count(*) FROM invoices, jsonb_array_elements(issues) x
WHERE received_at > now() - interval '30 days' GROUP BY 1 ORDER BY 2 DESC;

-- Lines that matched by description only, with their score (catalog gaps, supplier SKUs to map)
SELECT l.invoice_id, l.sku, l.description, c.sku AS catalog_sku, l.match_score
FROM invoice_lines l JOIN catalog c ON c.id = l.catalog_id
WHERE l.match_method = 'description' ORDER BY l.match_score;

-- How a description would match right now
SELECT sku, description, round(similarity(lower(description), lower('anti-fog safety glasses'))::numeric, 2) AS score
FROM catalog ORDER BY lower(description) <-> lower('anti-fog safety glasses') LIMIT 5;

-- Full history of one invoice
SELECT from_status, to_status, attempts, created_at FROM invoice_events WHERE invoice_id = 12 ORDER BY id;

-- Model usage
SELECT date_trunc('day', received_at)::date AS day, count(*), sum(ai_tokens) FROM invoices GROUP BY 1 ORDER BY 1 DESC;
```

## Data retention

PDFs are kept in `invoice_files.content`. n8n keeps run data for 14 days (`EXECUTIONS_DATA_MAX_AGE`); waiting
approval runs are not pruned. To drop PDF bytes older than your retention period while keeping the invoice record:

```sql
UPDATE invoice_files f SET content = '\x'::bytea
FROM invoices i
WHERE i.file_id = f.id AND i.status IN ('posted', 'rejected') AND i.done_at < now() - interval '400 days';
```
