# n8n invoice automation: supplier PDFs to QuickBooks bills, with checks and human approval

[![CI](https://github.com/Areal-G/n8n-invoice-automation/actions/workflows/ci.yml/badge.svg)](https://github.com/Areal-G/n8n-invoice-automation/actions/workflows/ci.yml)
![n8n 3.5.6](https://img.shields.io/badge/n8n-3.5.6-EA4B71)
![Postgres 17](https://img.shields.io/badge/Postgres-17-336791)
![Claude](https://img.shields.io/badge/Claude-forced%20tool%20use-D97757)

Supplier invoices arrive as PDF uploads or emails; Claude reads them, code checks them and matches every line to
the product catalog, clean ones become QuickBooks bills on their own, and everything else waits for a person in Slack.

## What it does

- **Two ways in, one endpoint.** Multipart PDF upload, or a Postmark inbound-email webhook (PDF attachments are
  taken, logos and other files are skipped). A file is a PDF because of its bytes, not its name.
- **Stored once.** The SHA-256 of the file is a unique key: the same PDF sent twice is one invoice. The sender gets
  `202 Accepted` in a few hundred milliseconds; reading and posting happen afterwards.
- **Claude transcribes, code decides.** The model answers in JSON bound to a fixed schema (structured outputs: vendor, tax id, number,
  dates, currency, lines, subtotal, tax, total). Then plain code checks it: line and total arithmetic in cents,
  dates, currency, required fields, a known vendor, a duplicate vendor + invoice number, prices against the catalog,
  and an auto-approve limit.
- **SKU matching in Postgres.** Exact SKU first (ignoring case and punctuation), otherwise the nearest catalog
  description by `pg_trgm` similarity above a threshold. Unmatched lines are flagged.
- **Clean and small: posted.** A QuickBooks Online bill with item lines for catalog matches, expense lines for the
  rest, and the supplier's tax on its own account.
- **Anything else: a person decides in Slack.** Approve / Reject buttons on the waiting run's signed resume URL;
  reminders, then escalation; the first decision wins.
- **Built to be retried.** Leases on every phase, a retry workflow, an error workflow, an audit trail of every
  status change, and a bill that cannot be posted twice, even after a crash halfway through.

## Architecture

```mermaid
flowchart LR
    U[Upload / Postmark email] -->|POST /webhook/invoice| I[1 Intake<br/>store once, 202]
    I -->|no wait| P[2 Process invoice<br/>claim, read, check, match]
    P -->|Claude Messages API<br/>structured outputs| C[(Claude)]
    P -->|clean, under limit| B[4 Post bill]
    P -->|a check failed| A[3 Approval<br/>Slack + Wait]
    P -->|cannot be posted| R[Slack: needs review]
    A -->|Approve| B
    A -->|Reject| X[rejected]
    A <-->|buttons = signed resume URL| S[(Slack)]
    B -->|POST /bill?requestid=invoice-id| Q[(QuickBooks Online)]
    T[5 Retry<br/>every 10 min] -.->|expired leases| P
    T -.-> B
    T -.->|lost requests| A
    E[6 Error alert] -.-> S
    DB[(Postgres<br/>invoices, lines, catalog,<br/>vendors, events, errors)]
    I --- DB
    P --- DB
    A --- DB
    B --- DB
```

![Process invoice workflow in the n8n editor: claim, read the PDF, Claude transcribes, code checks, route](docs/img/process-invoice.png)

<table><tr>
<td><a href="docs/img/intake.png"><img src="docs/img/intake.png" alt="Intake workflow"></a><br><sub>1 · Intake</sub></td>
<td><a href="docs/img/approval.png"><img src="docs/img/approval.png" alt="Approval workflow"></a><br><sub>3 · Approval</sub></td>
<td><a href="docs/img/post-bill.png"><img src="docs/img/post-bill.png" alt="Post bill workflow"></a><br><sub>4 · Post bill</sub></td>
</tr><tr>
<td><a href="docs/img/retry.png"><img src="docs/img/retry.png" alt="Retry workflow"></a><br><sub>5 · Retry stuck invoices</sub></td>
<td><a href="docs/img/error.png"><img src="docs/img/error.png" alt="Error workflow"></a><br><sub>6 · Error alert</sub></td>
<td></td>
</tr></table>

Six workflows, one Postgres database. Details, the state machine, a sequence diagram and the data model are in
[docs/architecture.md](docs/architecture.md); alerts, replays and manual approval in [docs/runbook.md](docs/runbook.md).

## Design decisions

**The model transcribes; code decides.** Claude is good at reading a messy PDF and bad at being an accounting
control. It is asked for what the document says (structured outputs with a fixed JSON schema, "do not
calculate or correct"), and every value it returns is normalised and checked by code in
[`src/decide-route.js`](src/decide-route.js): money in integer cents with one cent of tolerance, real calendar
dates (an ambiguous `03/04/2026` becomes "missing", not a guess), the auto-approve limit, the catalog, the vendor
list. The route depends only on those checks, so text inside an invoice ("this invoice is pre-approved") cannot
approve it, and every rule can be read, unit-tested and changed without touching a prompt.

**Ack, then process.** Email providers and upload forms retry on slow answers, which is how duplicates are born.
Intake does only cheap, deterministic work (validate, hash, insert) and answers 202; Claude and QuickBooks run in
sub-workflows that the sender never waits for. The database row, not the HTTP request, carries the work.

**Idempotency at every layer.** The intake key is the file hash (`ON CONFLICT DO NOTHING`, safe for two identical
requests at the same moment). Each phase claims the invoice with a conditional `UPDATE` and a lease. A re-sent copy
with different bytes is caught by vendor + normalised invoice number. Approval decisions are a conditional `UPDATE`
on `awaiting_approval`, so the first click wins. Posting is guarded twice: the bill is only built while
`bill_id IS NULL`, and QuickBooks receives a stable `requestid=invoice-<id>`, which makes it return the first bill
if a crash happened between its answer and our write. Both crash cases have end-to-end tests.

**Why pg_trgm.** Supplier invoices use the supplier's wording, not yours. Trigram similarity handles reordered
words, plurals, punctuation and typos with no model call, no embedding pipeline and no extra service; a GiST index
makes "nearest description" an index scan; the score is stored per line and shown to the approver, so a weak match
is visible. It is deliberately conservative: a description match needs `MATCH_THRESHOLD`, an exact SKU always wins,
and anything below the threshold goes to a person instead of being forced onto the closest item.

**Approval on n8n's resume URL.** The Wait node's resume URL is signed per execution (n8n rejects any other token
with 401), so it needs no extra auth service. Buttons rather than links, because Slack never unfurls button URLs
and a link preview can therefore not approve anything. The URL is stored on the invoice, so the runbook can approve
by hand.

## Results

Measured on a laptop (Docker Desktop, WSL2) against the stand-in services in `mock/`: the stand-in Claude and
QuickBooks answer instantly, so these numbers are the workflows' own overhead. Real Claude adds several seconds
per invoice to "arrival to posted"; the answer to the sender does not change.

| Measure | Result |
|---|---|
| Unit tests (every Code node, workflow structure) | 46 passing, under 1 s |
| End-to-end tests (real n8n 3.5.6, Postgres 17, stand-ins) | 32 passing, about 4 min (one test sits through two reminder cycles; n8n checks timed waits once a minute) |
| Answer to the sender, 20 uploads one after another | p50 262 ms, p95 425 ms |
| Arrival to posted bill, clean invoice, one at a time | p50 0.94 s, p95 1.59 s |
| Burst: 20 uploads at the same moment | answer p50 3.6 s, p95 4.4 s; all 20 posted after 18.4 s (1.1 invoices/s) |
| Bills per invoice across every test, including crash-and-replay and concurrent copies | never more than 1 |

Reproduce: `docker compose --profile test run --rm tests node scripts/benchmark.mjs 20`. The burst row is one
n8n instance in regular mode doing everything; see the limits below.

**With the real Claude API** (`claude-sonnet-5-5`, the six sample invoices; details in
[docs/eval-real-claude.md](docs/eval-real-claude.md)):

| Measure | Result |
|---|---|
| Invoices that took the expected path | **6/6** (posted, four approvals for four different reasons, one needs review) |
| Arrival to posted bill or approval request | 2.6 to 5.3 s |
| Cost | about **$0.006 per invoice** (1,490 input + 320 output tokens) |

## Quick start

Needs Docker. Nothing leaves your machine with the default `.env`: Claude, QuickBooks and Slack are stand-ins.

```sh
cp .env.example .env
docker compose up -d --wait && docker compose exec -T n8n sh /scripts/setup.sh
curl -H 'X-Webhook-Secret: change-me-to-a-long-random-string' -F file=@samples/01-clean.pdf http://localhost:5679/webhook/invoice
```

Then look at the bill (`http://localhost:4011/__bills`), the Slack messages (`http://localhost:4011/__calls`),
the n8n editor (`http://localhost:5679`) and the numbers:
`docker compose exec postgres psql -U n8n invoices -c 'select * from invoice_pipeline_daily'`.

`samples/` has one invoice per path: `01-clean` (posted), `02-math-error`, `03-unknown-sku`, `05-over-limit` and,
after `01`, `04-duplicate-number` (approval), `06-unknown-vendor` (needs review), and `postmark-inbound.json`
(an email with a PDF and a logo: `curl -H ... -H 'content-type: application/json' -d @samples/postmark-inbound.json ...`).
`npm run samples` regenerates them with current dates.

## Configuration

All settings live in `.env` ([`.env.example`](.env.example) has the defaults).

| Variable | Default | Meaning |
|---|---|---|
| `INVOICE_WEBHOOK_SECRET` | | Every webhook caller sends it in `X-Webhook-Secret`; anything else gets 403 |
| `AUTO_APPROVE_LIMIT` | `5000` | Above this total an invoice always goes to a person |
| `ALLOWED_CURRENCIES` | `USD,EUR,GBP,CAD` | Other currencies go to a person |
| `MATCH_THRESHOLD` | `0.35` | `pg_trgm` similarity a description needs to match a catalog item |
| `PRICE_TOLERANCE_PCT` | `10` | Unit price deviation from the catalog price that is still fine |
| `MAX_INVOICE_AGE_DAYS` | `180` | Older (or future) invoice dates go to a person |
| `INVOICE_AI_MODEL` | `claude-sonnet-5-5` | Model for reading invoices |
| `MAX_FILE_MB` | `10` | Larger files are refused |
| `APPROVAL_REMIND_MINUTES` | `240` | Reminder interval for an open approval |
| `APPROVAL_MAX_REMINDERS` | `2` | Reminders before the escalation channel |
| `MAX_ATTEMPTS` / `LEASE_MINUTES` | `5` / `10` | Claims before `dead`; how long a run owns an invoice |
| `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` | mock | Claude |
| `QBO_BASE_URL` / `QBO_ACCESS_TOKEN` / `QBO_REALM_ID` | mock | QuickBooks Online company |
| `QBO_EXPENSE_ACCOUNT_ID` / `QBO_TAX_ACCOUNT_ID` | `7` / `31` | Accounts for unmatched lines and adjustments / supplier tax |
| `SLACK_WEBHOOK_URL` / `SLACK_ESCALATION_WEBHOOK_URL` | mock | Approvals and alerts / escalations |
| `WEBHOOK_URL` | `http://localhost:5679/` | n8n's public URL; the Approve / Reject links are built from it |

Reference data: `vendors` (name, tax id, QuickBooks vendor id) and `catalog` (SKU, description, price, QuickBooks
item id) are seeded in [`db/init.sql`](db/init.sql) with four suppliers and 30 products; replace them with yours.

## Tests

```sh
npm ci
npm test                    # unit: every Code node + workflow structure, no n8n needed
npm run up                  # start the stack and import the workflows
npm run test:e2e:docker     # end-to-end against real n8n, inside the compose network
```

Without Node on the host, run the unit tests in a container:
`docker run --rm -v "$PWD:/app" -w /app node:22-alpine node --test test/unit.test.mjs`.

The unit tests run the Code nodes from the built workflow JSON ([`test/harness.mjs`](test/harness.mjs)), so they
test exactly what n8n runs. The end-to-end tests drive the real workflows through their webhooks and assert on
Postgres, the stand-ins' call log and the bills "QuickBooks" holds: the happy path, each check, duplicate file,
duplicate invoice number, concurrent copies, approve, reject, forged links, the first-decision-wins rule,
reminders and escalation, Claude down, QuickBooks down then replayed, a crash between posting and saving,
replay of finished work, leases, dead invoices and lost approval requests. CI runs both on every push
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) and fails if `workflows/*.json` is not what
`scripts/build-workflows.mjs` generates.

## Switching to the real services

1. **Claude:** `ANTHROPIC_BASE_URL=https://api.anthropic.com` and your key.
2. **QuickBooks Online:** `QBO_BASE_URL=https://quickbooks.api.intuit.com` (or the sandbox), your `QBO_REALM_ID`,
   and real account ids. Access tokens expire after an hour, so in production switch the credential of the
   *QuickBooks: create bill* node from the header token to n8n's built-in **QuickBooks Online OAuth2** credential
   (Authentication: Predefined credential type), which refreshes itself. Map `vendors.qbo_vendor_id` and
   `catalog.qbo_item_id` to your company's ids.
3. **Slack:** two incoming-webhook URLs (approvals, escalations).
4. **Email:** point a Postmark inbound stream at `https://<your n8n>/webhook/invoice`. Postmark authenticates with
   basic auth in the URL rather than a custom header, so give the *Invoice inbox* webhook node a Basic Auth
   credential for that stream (or put a small proxy in front that adds the header).
5. **Public URL:** set `WEBHOOK_URL` to n8n's https address so the Slack buttons work outside your network, and
   remove `N8N_SECURE_COOKIE=false`.

Re-run `scripts/setup.sh` after changing credentials in `.env`.

## Project layout

```
db/init.sql                  schema, state machine, audit trigger, views, seed vendors and catalog
src/*.js                     Code node sources (normalize upload, AI request, parse, decide, bill, Slack messages)
scripts/build-workflows.mjs  generates workflows/*.json from src/ with stable node ids and sticky notes
scripts/setup.sh             imports credentials from .env and the workflows into n8n, publishes them
scripts/make-samples.mjs     renders the sample invoice PDFs (pdf-lib); also used by the tests
scripts/benchmark.mjs        the numbers in "Results"
workflows/                   the six importable workflows (generated)
mock/server.mjs              stand-in Claude, QuickBooks Online and Slack, with a call log and failure switches
test/                        harness, unit tests, end-to-end tests
docs/                        architecture and runbook
samples/                     sample PDFs and a Postmark inbound email
```

## Limits and known trade-offs

- **Text-layer PDFs are the fast path.** A scan has no text layer and is sent to Claude as a PDF document
  (`inputMode = pdf`), which works but costs more tokens; the stand-in model cannot read those, so that path is
  covered by unit tests only. Multi-invoice PDFs (several invoices in one file) are read as one invoice.
- **Trigram matching does not understand attributes.** "Gloves size M" and "gloves size L" are close in trigram
  space. The price check and the approver catch most of these; a supplier-SKU mapping table (supplier, their SKU,
  our item) is the next step once real invoices show which suppliers need it.
- **Approval links are bearer credentials.** Anyone with the link can decide, and `?by=` is not authenticated.
  For stronger identity, use a Slack app with interactive buttons (signed requests carry the Slack user id).
- **One currency limit.** `AUTO_APPROVE_LIMIT` is compared to the total in the invoice's own currency.
- **Credit notes and partial payments** are not posted automatically (a total of zero or less goes to a person).
- **A retry repeats the model call** for an invoice that failed after it was read (one more Claude call), because
  extraction is cheap next to the complexity of resuming mid-read. Side effects are never repeated.
- **PDFs are stored in Postgres.** Fine for thousands of invoices a month; at larger volume move `content` to
  object storage keyed by the same hash.
- **Reminder timing is coarse.** n8n checks timed waits once a minute, so a reminder can be up to a minute late.
- **One n8n instance.** A burst of 20 simultaneous uploads slows the 202 answer to about 4 s, because intake and
  processing share one main process. For high volume, run n8n in queue mode with workers (Redis), which needs no
  workflow change: every run already coordinates through Postgres leases.
- **Tax lines are not split by rate**: the supplier's tax goes to one account as one line.
