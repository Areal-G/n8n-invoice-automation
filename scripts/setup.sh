#!/bin/sh
# Runs inside the n8n container:  docker compose exec n8n sh /scripts/setup.sh
# 1. creates the four credentials from .env (n8n encrypts them on import)
# 2. imports the six workflows and publishes them, so the webhooks, the schedule, the sub-workflows and
#    the error workflow are live (n8n 3 only runs published workflows)
set -e

node -e '
const e = process.env;
const creds = [
  { id: "cred-inv-webhook", name: "Invoice webhook secret", type: "httpHeaderAuth",
    data: { name: "X-Webhook-Secret", value: e.INVOICE_WEBHOOK_SECRET } },
  { id: "cred-inv-anthropic", name: "Anthropic", type: "anthropicApi",
    data: { apiKey: e.ANTHROPIC_API_KEY, url: e.ANTHROPIC_BASE_URL || "https://api.anthropic.com" } },
  { id: "cred-inv-qbo", name: "QuickBooks token", type: "httpHeaderAuth",
    data: { name: "Authorization", value: e.QBO_ACCESS_TOKEN ? "Bearer " + e.QBO_ACCESS_TOKEN : undefined } },
  { id: "cred-inv-postgres", name: "Invoices database", type: "postgres",
    data: { host: "postgres", port: 5432, database: "invoices", user: e.POSTGRES_USER, password: e.POSTGRES_PASSWORD, ssl: "disable" } },
];
for (const c of creds) if (Object.values(c.data).some((v) => v === undefined)) { console.error("missing .env value for " + c.name); process.exit(1); }
require("fs").writeFileSync("/tmp/creds.json", JSON.stringify(creds));
'
# On a brand-new instance n8n creates its encryption key a moment after it reports healthy: retry until it exists.
for i in 1 2 3 4 5 6 7 8 9 10; do
  if n8n import:credentials --input=/tmp/creds.json 2>/tmp/import.log; then break; fi
  if [ "$i" = 10 ]; then cat /tmp/import.log; exit 1; fi
  sleep 3
done
rm -f /tmp/creds.json

n8n import:workflow --separate --input=/workflows
# Error workflow and sub-workflows first, so nothing live can call a workflow that is not published yet.
for id in InvErrorAlert0001 InvPostBill000001 InvApproval000001 InvProcess0000001 InvRetry000000001 InvIntake00000001; do
  n8n publish:workflow --id=$id
done

echo
echo "Done. Send invoices to http://localhost:5679/webhook/invoice (give n8n a few seconds), for example:"
echo "  curl -H 'X-Webhook-Secret: <INVOICE_WEBHOOK_SECRET>' -F file=@samples/01-clean.pdf http://localhost:5679/webhook/invoice"
echo "Calls to the stand-in APIs: http://localhost:4011/__calls   Bills: http://localhost:4011/__bills"
echo "Numbers: docker compose exec postgres psql -U n8n invoices -c 'select * from invoice_pipeline_daily'"
