# Architecture

Six n8n workflows around one Postgres database. The workflows hold no state of their own: every decision and
every side effect is written to the `invoices` row first, so any run can stop at any point and the next run
continues from what the row says.

| Workflow | Trigger | Does |
|---|---|---|
| 1 Intake | `POST /webhook/invoice` | Validates the upload, stores each PDF once (SHA-256 key), answers 202, starts *Process* per new invoice |
| 2 Process invoice | sub-workflow | Claims the invoice, reads it with Claude, runs the checks and SKU matching, decides the route |
| 3 Approval | sub-workflow, `POST /webhook/invoice-approval-request` | Slack request with Approve / Reject, waits on the run's resume URL, reminds, escalates |
| 4 Post bill | sub-workflow | Claims the posting, builds the QuickBooks bill, posts it once, stores the bill id |
| 5 Retry stuck invoices | every 10 min, `POST /webhook/invoice-retry` | Re-runs expired leases, gives up after `MAX_ATTEMPTS`, re-sends lost approval requests |
| 6 Error alert | n8n error workflow | Any failure above: row in `workflow_errors` + Slack |

Sub-workflow calls form a tree (Process → Approval → Post bill, Process → Post bill), never a cycle: n8n 3 refuses
to publish a workflow whose sub-workflow is not published yet, so a cycle could never be deployed. A unit test
checks this.

## State machine

```mermaid
stateDiagram-v2
    [*] --> received: PDF stored (intake)
    received --> processing: claimed (lease)
    processing --> processing: lease expired, claimed again
    processing --> approved: all checks pass, total <= AUTO_APPROVE_LIMIT
    processing --> awaiting_approval: any check fails
    processing --> needs_review: unreadable, field missing, vendor not mapped
    awaiting_approval --> approved: Approve link
    awaiting_approval --> rejected: Reject link
    approved --> posting: claimed (lease)
    posting --> posting: lease expired, claimed again
    posting --> posted: bill id stored
    received --> dead: MAX_ATTEMPTS
    processing --> dead: MAX_ATTEMPTS
    approved --> dead: MAX_ATTEMPTS
    posting --> dead: MAX_ATTEMPTS
    posted --> [*]
    rejected --> [*]
    needs_review --> [*]
    dead --> [*]
```

Every transition is one conditional `UPDATE ... WHERE id = $1 AND status = <expected> RETURNING ...`. A run that
gets no row back stops: someone else holds the lease, or the invoice has moved on. A trigger copies every status
change into `invoice_events`, so the audit trail cannot be skipped by any workflow path.

Leases: a claim stamps `claimed_at`. Another run may take over only after `LEASE_MINUTES`. The retry workflow
finds `received`/`approved` invoices that nobody picked up and `processing`/`posting` invoices whose lease expired,
and re-runs the right sub-workflow. `attempts` counts claims; `MAX_ATTEMPTS` turns a poison invoice into `dead`
plus a Slack message instead of an endless loop. Approval resets `attempts`, so a slow read never blocks posting.

## Sequence: an invoice that needs a person

```mermaid
sequenceDiagram
    autonumber
    participant S as Supplier / AP inbox
    participant I as 1 Intake
    participant P as 2 Process
    participant DB as Postgres
    participant C as Claude
    participant A as 3 Approval
    participant SL as Slack
    participant B as 4 Post bill
    participant Q as QuickBooks

    S->>I: PDF (multipart or Postmark JSON)
    I->>DB: INSERT file ON CONFLICT (sha256) DO NOTHING
    I-->>S: 202 {accepted:[id]}  (or 200 duplicate)
    I->>P: start (no wait)
    P->>DB: claim (received -> processing)
    P->>P: PDF text layer (Extract From File)
    P->>C: messages, output_config.format = invoice JSON schema
    C-->>P: JSON {vendor, number, dates, lines, totals}
    P->>DB: save header + lines (upsert)
    P->>DB: SKU match (exact, else pg_trgm nearest)
    P->>DB: vendor lookup + same vendor/number?
    P->>P: Decide route (code)
    P->>DB: status = awaiting_approval, issues
    P->>A: start (no wait)
    A->>DB: store resume URL
    A->>SL: message with Approve / Reject buttons
    A->>A: Wait (resume URL, limit APPROVAL_REMIND_MINUTES)
    SL-->>A: GET resume URL ?signature=..&decision=approve
    A->>DB: UPDATE ... WHERE status = 'awaiting_approval'
    A-->>SL: 200 Approved
    A->>B: start (no wait)
    B->>DB: claim (approved -> posting)
    B->>Q: POST /bill?requestid=invoice-<id>
    Q-->>B: Bill {Id}
    B->>DB: status = posted, bill_id
```

A clean invoice skips the approval part (steps 13 to 21): *Process* sets `approved` with
`decided_by = 'rule: auto-approve'` and starts *Post bill* directly.

## Data model

```mermaid
erDiagram
    invoice_files ||--|| invoices : "one file, one invoice"
    invoices ||--o{ invoice_lines : has
    invoices ||--o{ invoice_events : "status history"
    invoices }o--o| vendors : "mapped to"
    invoice_lines }o--o| catalog : "matched to"

    invoice_files {
        bigint id PK
        text sha256 UK "idempotency key of the intake"
        bytea content
        text source "upload | email"
        text sender
    }
    invoices {
        bigint id PK
        text status "state machine above"
        int attempts
        timestamptz claimed_at "lease"
        text vendor_key "generated: tax id or name"
        text invoice_number_norm "generated: A-Z0-9 only"
        jsonb extraction "what the model returned"
        jsonb issues "what the checks found"
        text approval_url "signed resume URL"
        text bill_id "set once; never post again"
    }
    invoice_lines {
        int line_no
        text sku
        numeric amount
        text match_method "sku | description | none"
        real match_score "pg_trgm similarity"
    }
    vendors {
        text tax_id_norm UK
        text qbo_vendor_id
    }
    catalog {
        text sku_norm UK
        text description "GiST trigram index"
        numeric unit_price
        text qbo_item_id
    }
```

`workflow_errors` (one row per failed run) and two views complete it: `invoice_pipeline_daily` (volume, auto rate,
median time to post) and `approval_queue` (what is waiting, why, for how long).

## Idempotency, layer by layer

| Layer | Duplicate it stops | How |
|---|---|---|
| Intake | the same PDF sent twice (retries, two mailboxes, a double click) | `invoice_files.sha256` unique; `ON CONFLICT DO NOTHING` decides atomically |
| Process | two runs for one invoice | lease claim with a conditional `UPDATE` |
| Checks | a re-sent copy of an invoice already received (different bytes) | same `vendor_key` + `invoice_number_norm` → approval with the earlier invoice named |
| Approval | two clicks, a click after a manual decision, an old message after a re-send | `UPDATE ... WHERE status = 'awaiting_approval'`; the first decision wins, the rest get 409 |
| Post bill | a retry after the bill was saved | the bill is only loaded while `bill_id IS NULL` |
| Post bill | a crash between the QuickBooks call and saving its answer | stable `requestid=invoice-<id>`: QuickBooks returns the first bill for a repeated request id |

The duplicate-number check runs in its own statement after the extraction is committed. Of two copies processed
at the same moment, whichever checks second sees the first, so at most one of them can be auto-approved. A test
sends both copies at once and asserts that no second bill appears.
