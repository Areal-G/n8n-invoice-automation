# Reading invoices with the real Claude API

Run on 10 December 2026: the six sample invoices from [`scripts/make-samples.mjs`](../scripts/make-samples.mjs)
(rendered as PDFs with current dates) sent through the full stack with only the reading step pointed at the real
Claude API (`claude-sonnet-5-5`, the default `INVOICE_AI_MODEL`). QuickBooks and Slack were the stand-ins.
To repeat it, follow the comments at the top of [`docker-compose.eval-real.yml`](../docker-compose.eval-real.yml)
(`npm run eval` prints the same report against the stand-in).

## Result

**6 of 6 invoices took the expected path, with the same values as the stand-in's reference reading.**

| Invoice | Expected | Real Claude |
| --- | --- | --- |
| 01 clean | posted automatically | posted, 5/5 lines matched to the catalog |
| 02 math error | approval: subtotal does not match the lines | approval, `subtotal_mismatch` |
| 03 unknown SKU | approval: one line matches no catalog item | approval, `unmatched_sku` (2/3 lines matched) |
| 04 duplicate number | approval: same vendor and number as 01 | approval, `duplicate_invoice` |
| 05 over limit | approval: total above the auto-approve limit | approval, `over_limit` ($12,576.90) |
| 06 unknown vendor | needs review: vendor not mapped to QuickBooks | needs review, `unknown_vendor` |

| Metric | Result |
| --- | --- |
| Answer to the sender (`202`) | 123 to 331 ms |
| Arrival to posted bill or approval request | 2.6 to 5.3 s (median about 3.4 s) |
| Tokens per invoice | about 1,490 in, 320 out |
| Cost per invoice at list price ($2 / $10 per million tokens) | about $0.006 (roughly $6 per 1,000 invoices) |

## What the first real run caught

The workflow was first written for a forced tool call with `temperature: 0`. Current Claude Sonnet models answer
`400` to both, so against the real API every invoice would have gone to "needs review" while the stand-in kept the
tests green. The request now uses structured outputs (`output_config.format` with the invoice JSON schema, every
object closed with `additionalProperties: false`), sends no sampling parameters, and asks the API to fall back to
another model if a safety classifier declines (`fallbacks: "default"`). The stand-in now refuses forced tools and
sampling parameters the way the real API does, and the unit tests check the request shape.

## Raw output

```text
01-clean.pdf             posted            []
  expected: posted automatically
  read: Acme Industrial Supply LLC | AIS-26-10482 | total 668.27 | 5/5 lines matched to the catalog
  answered in 331 ms, settled in 5.3 s, 1989 tokens
02-math-error.pdf        awaiting_approval [subtotal_mismatch]
  expected: approval: subtotal does not match the lines
  read: PackRight Packaging Co. | PR-118204 | total 807.71 | 3/3 lines matched to the catalog
  answered in 123 ms, settled in 3.4 s, 1756 tokens
03-unknown-sku.pdf       awaiting_approval [unmatched_sku]
  expected: approval: one line matches no catalog item
  read: Brightline Safety Products Inc. | BSP-2026-0907 | total 768.36 | 2/3 lines matched to the catalog
  answered in 199 ms, settled in 3.3 s, 1743 tokens
04-duplicate-number.pdf  awaiting_approval [duplicate_invoice]
  expected: approval: same vendor and invoice number as 01 (send 01 first)
  read: Acme Industrial Supply LLC | AIS-26-10482 | total 668.27 | 5/5 lines matched to the catalog
  answered in 330 ms, settled in 4.0 s, 2008 tokens
05-over-limit.pdf        awaiting_approval [over_limit]
  expected: approval: total above the auto-approve limit
  read: Northgate Electrical Wholesale | NEW-55120 | total 12576.90 | 3/3 lines matched to the catalog
  answered in 189 ms, settled in 2.6 s, 1769 tokens
06-unknown-vendor.pdf    needs_review      [unknown_vendor]
  expected: needs review: vendor is not mapped to QuickBooks
  read: Coastal Janitorial Supply | CJS-4410 | total 217.34 | 1/1 lines matched to the catalog
  answered in 178 ms, settled in 2.7 s, 1568 tokens

6 invoices, 10833 model tokens in total (1806 per invoice).
```
