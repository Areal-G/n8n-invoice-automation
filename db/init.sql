-- Runs once when the Postgres container is first created.
-- Two databases: "n8n" (n8n's own data) and "invoices" (this project's data).
CREATE DATABASE invoices;
\connect invoices

CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- ---------------------------------------------------------------------------------------------------
-- Reference data: who we buy from and what we buy. Both map to QuickBooks ids.
-- ---------------------------------------------------------------------------------------------------
CREATE TABLE vendors (
  id             serial PRIMARY KEY,
  name           text NOT NULL,
  tax_id         text,
  -- "31-4567890", "31 4567890" and "314567890" are the same vendor
  tax_id_norm    text GENERATED ALWAYS AS (nullif(regexp_replace(upper(coalesce(tax_id, '')), '[^A-Z0-9]', '', 'g'), '')) STORED UNIQUE,
  qbo_vendor_id  text NOT NULL
);
CREATE UNIQUE INDEX vendors_name_idx ON vendors (lower(name));

CREATE TABLE catalog (
  id           serial PRIMARY KEY,
  sku          text NOT NULL UNIQUE,
  sku_norm     text GENERATED ALWAYS AS (regexp_replace(upper(sku), '[^A-Z0-9]', '', 'g')) STORED UNIQUE,
  description  text NOT NULL,
  unit_price   numeric(12, 2) NOT NULL,
  qbo_item_id  text NOT NULL,
  active       boolean NOT NULL DEFAULT true
);
-- GiST (not GIN) so "ORDER BY description <-> $text LIMIT 1" is an index scan: nearest neighbour by trigram distance.
CREATE INDEX catalog_description_trgm ON catalog USING gist (lower(description) gist_trgm_ops);

-- ---------------------------------------------------------------------------------------------------
-- Intake: every PDF is stored once. The SHA-256 of its bytes is the idempotency key.
-- ---------------------------------------------------------------------------------------------------
CREATE TABLE invoice_files (
  id           bigserial PRIMARY KEY,
  sha256       text NOT NULL UNIQUE,
  file_name    text NOT NULL,
  size_bytes   int  NOT NULL,
  content      bytea NOT NULL,
  source       text NOT NULL CHECK (source IN ('upload', 'email')),
  sender       text,
  subject      text,
  received_at  timestamptz NOT NULL DEFAULT now()
);

-- One row per invoice. status is a small state machine (docs/architecture.md):
--   received -> processing -> posting -> posted                      (clean and under the limit)
--                         \-> awaiting_approval -> approved -> posting -> posted
--                         |                     \-> rejected
--                         \-> needs_review                          (unreadable, or vendor not mapped)
--   received / processing / posting: lease expires -> claimed again; after MAX_ATTEMPTS -> dead
CREATE TABLE invoices (
  id                     bigserial PRIMARY KEY,
  file_id                bigint NOT NULL UNIQUE REFERENCES invoice_files (id),
  status                 text   NOT NULL DEFAULT 'received'
                         CHECK (status IN ('received', 'processing', 'awaiting_approval', 'approved', 'posting',
                                           'posted', 'rejected', 'needs_review', 'dead')),
  attempts               int    NOT NULL DEFAULT 0,
  claimed_at             timestamptz,              -- lease start of the current attempt

  -- What the model read (a proposal; every value is checked by code before it is used)
  vendor_name            text,
  vendor_tax_id          text,
  invoice_number         text,
  issue_date             date,
  due_date               date,
  currency               char(3),
  subtotal               numeric(14, 2),
  tax                    numeric(14, 2),
  total                  numeric(14, 2),
  extraction             jsonb,                    -- the full normalised tool input, for audit
  ai_model               text,
  ai_tokens              int,
  vendor_key             text GENERATED ALWAYS AS (coalesce(
                           nullif(regexp_replace(upper(coalesce(vendor_tax_id, '')), '[^A-Z0-9]', '', 'g'), ''),
                           lower(btrim(vendor_name)))) STORED,
  invoice_number_norm    text GENERATED ALWAYS AS (
                           nullif(regexp_replace(upper(coalesce(invoice_number, '')), '[^A-Z0-9]', '', 'g'), '')) STORED,
  vendor_id              int REFERENCES vendors (id),

  -- What the code decided
  route                  text CHECK (route IN ('auto', 'approval', 'manual')),
  issues                 jsonb NOT NULL DEFAULT '[]',

  -- Human approval
  approval_url           text,                     -- n8n resume URL of the waiting approval run (signed)
  approval_requested_at  timestamptz,
  reminders              int NOT NULL DEFAULT 0,
  escalated_at           timestamptz,
  decided_by             text,
  decided_at             timestamptz,
  reject_reason          text,

  -- Accounting (QuickBooks bill). A non-null bill_id means "never post again".
  bill_id                text,
  posted_at              timestamptz,

  received_at            timestamptz NOT NULL DEFAULT now(),
  done_at                timestamptz,
  updated_at             timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoices_status_idx ON invoices (status, updated_at);
CREATE INDEX invoices_duplicate_idx ON invoices (invoice_number_norm, vendor_key);

CREATE TABLE invoice_lines (
  id            bigserial PRIMARY KEY,
  invoice_id    bigint NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
  line_no       int    NOT NULL,
  sku           text,
  description   text   NOT NULL,
  quantity      numeric(14, 4) NOT NULL,
  unit_price    numeric(14, 4) NOT NULL,
  amount        numeric(14, 2) NOT NULL,
  catalog_id    int REFERENCES catalog (id),
  match_method  text CHECK (match_method IN ('sku', 'description', 'none')),
  match_score   real,
  UNIQUE (invoice_id, line_no)
);

-- Audit trail: every status change, written by a trigger so no workflow path can forget it.
CREATE TABLE invoice_events (
  id           bigserial PRIMARY KEY,
  invoice_id   bigint NOT NULL REFERENCES invoices (id) ON DELETE CASCADE,
  from_status  text,
  to_status    text NOT NULL,
  attempts     int,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX invoice_events_invoice_idx ON invoice_events (invoice_id, id);

CREATE FUNCTION log_invoice_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.status IS DISTINCT FROM OLD.status THEN
    INSERT INTO invoice_events (invoice_id, from_status, to_status, attempts)
    VALUES (NEW.id, CASE WHEN TG_OP = 'UPDATE' THEN OLD.status END, NEW.status, NEW.attempts);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invoices_status_log AFTER INSERT OR UPDATE OF status ON invoices
  FOR EACH ROW EXECUTE FUNCTION log_invoice_status();

-- Every workflow failure, for the runbook and the weekly review.
CREATE TABLE workflow_errors (
  id            bigserial PRIMARY KEY,
  workflow      text,
  node          text,
  message       text,
  execution_id  text,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------------
-- Views for people
-- ---------------------------------------------------------------------------------------------------
CREATE VIEW invoice_pipeline_daily AS
SELECT
  date_trunc('day', received_at)::date                                     AS day,
  count(*)                                                                 AS invoices,
  count(*) FILTER (WHERE status = 'posted')                                AS posted,
  count(*) FILTER (WHERE status = 'posted' AND route = 'auto')              AS posted_untouched,
  count(*) FILTER (WHERE status = 'awaiting_approval')                     AS awaiting_approval,
  count(*) FILTER (WHERE status = 'rejected')                              AS rejected,
  count(*) FILTER (WHERE status = 'needs_review')                          AS needs_review,
  count(*) FILTER (WHERE status = 'dead')                                  AS dead,
  round(100.0 * count(*) FILTER (WHERE route = 'auto')
        / nullif(count(*) FILTER (WHERE route IS NOT NULL), 0), 1)         AS auto_rate_pct,
  round(percentile_cont(0.5) WITHIN GROUP
        (ORDER BY extract(epoch FROM posted_at - received_at))
        FILTER (WHERE route = 'auto')::numeric, 2)                         AS median_seconds_to_post_auto,
  sum(ai_tokens)                                                           AS ai_tokens
FROM invoices
GROUP BY 1
ORDER BY 1 DESC;

CREATE VIEW approval_queue AS
SELECT i.id, i.vendor_name, i.invoice_number, i.currency, i.total,
       (SELECT string_agg(x ->> 'message', '; ') FROM jsonb_array_elements(i.issues) x) AS why,
       i.reminders, i.escalated_at, i.approval_requested_at,
       now() - i.approval_requested_at AS waiting_for,
       i.approval_url
FROM invoices i
WHERE i.status = 'awaiting_approval'
ORDER BY i.approval_requested_at NULLS FIRST;

-- ---------------------------------------------------------------------------------------------------
-- Seed data: four suppliers and 30 catalog items (MRO, packaging and electrical supplies)
-- ---------------------------------------------------------------------------------------------------
INSERT INTO vendors (name, tax_id, qbo_vendor_id) VALUES
  ('Acme Industrial Supply LLC',      '31-4567890', '56'),
  ('PackRight Packaging Co.',         '84-2219034', '57'),
  ('Brightline Safety Products Inc.', '46-7781120', '58'),
  ('Northgate Electrical Wholesale',  '27-5530418', '59');

INSERT INTO catalog (sku, description, unit_price, qbo_item_id) VALUES
  ('BRG-6204-2RS',    'Ball bearing 6204-2RS sealed 20x47x14 mm',            3.85, '101'),
  ('BRG-6205-ZZ',     'Ball bearing 6205-ZZ shielded 25x52x15 mm',           4.40, '102'),
  ('BLT-M8X30-SS',    'Hex bolt M8 x 30 mm stainless A2, box of 100',       18.90, '103'),
  ('NUT-M8-SS',       'Hex nut M8 stainless A2, box of 100',                 6.75, '104'),
  ('WSH-M8-SS',       'Flat washer M8 stainless A2, box of 200',             5.20, '105'),
  ('CUT-FLD-5L',      'Semi-synthetic cutting fluid 5 L',                   38.00, '106'),
  ('LUB-SPR-400',     'Multi-use lubricant spray 400 ml',                    6.80, '107'),
  ('CLN-DEG-1G',      'Heavy-duty degreaser concentrate 1 gal',             17.20, '108'),
  ('ABS-SOCK-48',     'Oil absorbent sock 3 x 48 in, pack of 12',           44.00, '109'),
  ('FLT-AIR-20X25',   'Pleated air filter MERV 11 20 x 25 x 1 in',           8.40, '110'),
  ('GLV-NIT-L',       'Nitrile disposable gloves size L, box of 100',       11.50, '111'),
  ('GLV-NIT-M',       'Nitrile disposable gloves size M, box of 100',       11.50, '112'),
  ('GLV-CUT-A4-9',    'Cut-resistant work gloves level A4 size 9',           7.90, '113'),
  ('EYE-SAF-CLR',     'Safety glasses clear lens anti-fog',                  3.25, '114'),
  ('EAR-PLG-200',     'Foam ear plugs, box of 200 pairs',                   24.00, '115'),
  ('VST-HV-C2-L',     'High-visibility safety vest class 2 size L',          8.95, '116'),
  ('TAP-PKG-48',      'Packing tape clear 48 mm x 66 m',                     2.10, '117'),
  ('BOX-RSC-12',      'Shipping box single wall 12 x 10 x 8 in, bundle of 25', 21.50, '118'),
  ('BOX-RSC-16',      'Shipping box single wall 16 x 12 x 10 in, bundle of 25', 27.25, '119'),
  ('MLR-POLY-1013',   'Poly mailer 10 x 13 in, pack of 100',                14.90, '120'),
  ('MLR-BUB-6',       'Bubble mailer #6 12.5 x 19 in, pack of 50',          29.00, '121'),
  ('LBL-4X6-TH',      'Thermal shipping labels 4 x 6 in, roll of 500',      12.40, '122'),
  ('WRP-BUB-12',      'Bubble wrap roll 12 in x 175 ft',                    23.60, '123'),
  ('FIL-VOID-KR',     'Kraft void fill paper roll 15 in x 1200 ft',         41.00, '124'),
  ('STR-WRP-18',      'Stretch wrap film 18 in x 1500 ft 80 gauge',         19.75, '125'),
  ('CBL-THHN-12',     'THHN copper building wire 12 AWG, 500 ft spool',     96.00, '126'),
  ('CON-LVR-3',       'Lever wire connectors 3-port, box of 50',            22.50, '127'),
  ('LED-PNL-2X4',     'LED flat panel 2 x 4 ft 50 W 4000K',                 64.00, '128'),
  ('BRK-20A-1P',      'Circuit breaker 20 A single pole',                    9.85, '129'),
  ('TAP-ELEC-BLK',    'Electrical insulation tape black 19 mm x 20 m',       1.35, '130');
