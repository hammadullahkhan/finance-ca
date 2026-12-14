# 03 — Data Model

Single SQLite file at `./data/finance.db`. Gitignored. Never leaves the machine.

## Design principles

1. **Raw text is never discarded.** `transactions.raw_description` keeps the
   bank's original string forever. Categorization and merchant normalization are
   derived columns that can always be recomputed from raw.
2. **Ingestion is idempotent.** Every source file is hashed; every transaction
   has a deterministic natural key. Re-running an ingest inserts nothing new.
3. **Money is `INTEGER` cents.** There is no `REAL` column anywhere in this
   schema. Every table is declared `STRICT`, so SQLite itself rejects a
   fractional value in an `INTEGER` column; `CHECK` constraints also enforce
   the date shape and the 4-digit mask (`src/store/migrations.ts`).
4. **Provenance on every derived value.** If a category came from a rule, the
   rule id is recorded. If a fact came from the user's mouth, that's recorded.

## Schema

```sql
-- ─── Accounts ────────────────────────────────────────────────────────────────
CREATE TABLE accounts (
  account_id        TEXT PRIMARY KEY,        -- 'td-visa-4417'
  institution       TEXT NOT NULL,           -- 'TD'
  kind              TEXT NOT NULL,           -- chequing|credit_card|mortgage|rrsp|...
  nickname          TEXT,
  currency          TEXT NOT NULL DEFAULT 'CAD',
  mask              TEXT,                    -- last 4 only. NEVER a full account number.
  opened_date       TEXT,
  closed_date       TEXT,
  created_at        TEXT NOT NULL,
  CHECK (kind IN ('chequing','savings','credit_card','line_of_credit','mortgage','loan',  -- 'loan': migration 8
                  'rrsp','tfsa','resp','fhsa','non_registered','other'))
);

-- ─── Ingest batches (one per source file) ────────────────────────────────────
CREATE TABLE ingest_batches (
  batch_id          TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(account_id),
  source_path       TEXT NOT NULL,
  source_sha256     TEXT NOT NULL UNIQUE,    -- idempotency key
  parser_id         TEXT NOT NULL,           -- 'td-visa-pdf@2'
  parser_version    INTEGER NOT NULL,
  period_from       TEXT,
  period_to         TEXT,
  period_source     TEXT NOT NULL,           -- 'statement' (printed on it) | 'derived_from_rows'
  opening_balance_cents INTEGER,
  closing_balance_cents INTEGER,
  balance_reconciles    INTEGER,             -- 0|1; NULL = not checkable (no opening balance: OFX, balance-less CSVs). Migration 3.
  rows_parsed       INTEGER NOT NULL,
  rows_inserted     INTEGER NOT NULL,
  rows_failed       INTEGER NOT NULL,
  warnings_json     TEXT NOT NULL DEFAULT '[]',
  ingested_at       TEXT NOT NULL
);

-- ─── Transactions ───────────────────────────────────────────────────────────
CREATE TABLE transactions (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(account_id),
  batch_id          TEXT NOT NULL REFERENCES ingest_batches(batch_id),
  txn_date          TEXT NOT NULL,           -- YYYY-MM-DD, transaction date
  posted_date       TEXT,                    -- may differ on credit cards
  amount_cents      INTEGER NOT NULL,        -- NEGATIVE = money out. Always.
  raw_description   TEXT NOT NULL,           -- untouched bank string
  merchant          TEXT,                    -- normalized, derived
  category          TEXT REFERENCES categories(name),
  category_source   TEXT,                    -- 'rule:<id>' | 'manual' | 'default' | NULL
  is_transfer       INTEGER NOT NULL DEFAULT 0,  -- internal moves, excluded from spend
  transfer_pair_id  TEXT REFERENCES transactions(id),  -- the other leg, when matched
  transfer_source   TEXT,                    -- 'paired' | 'rule:<id>' | NULL
  natural_key       TEXT NOT NULL,           -- see below
  UNIQUE (account_id, natural_key)
);

CREATE INDEX idx_txn_date      ON transactions(txn_date);
CREATE INDEX idx_txn_acct_date ON transactions(account_id, txn_date);
CREATE INDEX idx_txn_category  ON transactions(category, txn_date);
CREATE INDEX idx_txn_merchant  ON transactions(merchant);

-- ─── Categories (tree, 2 levels max) ────────────────────────────────────────
CREATE TABLE categories (
  name              TEXT PRIMARY KEY,
  parent            TEXT REFERENCES categories(name),
  is_discretionary  INTEGER NOT NULL DEFAULT 1,
  is_transfer       INTEGER NOT NULL DEFAULT 0,  -- rows in this category are internal moves
  is_sensitive      INTEGER NOT NULL DEFAULT 0,  -- redacted in tool output (doc 06 §3.1)
  cra_line          TEXT,                    -- e.g. '21400' for childcare
  created_at        TEXT NOT NULL
);

-- ─── Categorization rules ───────────────────────────────────────────────────
CREATE TABLE category_rules (
  rule_id           TEXT PRIMARY KEY,
  match_type        TEXT NOT NULL,           -- merchant_exact|merchant_contains|description_regex|transaction_id
  pattern           TEXT NOT NULL,
  category          TEXT NOT NULL REFERENCES categories(name),
  priority          INTEGER NOT NULL DEFAULT 100,  -- lower wins
  is_user_defined   INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL
);

-- ─── Balances (from statement headers, not computed) ────────────────────────
CREATE TABLE balances (
  account_id        TEXT NOT NULL REFERENCES accounts(account_id),
  as_of_date        TEXT NOT NULL,
  balance_cents     INTEGER NOT NULL,
  source            TEXT NOT NULL,           -- 'statement' | 'statement_month_end' (derived, reconciled batches only; migration 5) | 'user_stated'
  batch_id          TEXT REFERENCES ingest_batches(batch_id),
  PRIMARY KEY (account_id, as_of_date, source)
);

-- ─── Account facts (everything not in a statement) ──────────────────────────
CREATE TABLE account_facts (
  account_id        TEXT NOT NULL REFERENCES accounts(account_id),
  fact_key          TEXT NOT NULL,           -- 'rate_percent', 'cra_rrsp_room_cents'
  fact_value        TEXT NOT NULL,           -- stringified; typed on read
  value_type        TEXT NOT NULL,           -- int_cents|int|percent|date|string|enum|bool (int, bool: migration 2)
  source            TEXT NOT NULL,           -- 'user_stated' | 'document'
  as_of_date        TEXT NOT NULL,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (account_id, fact_key)
);

-- ─── RESP beneficiaries ─────────────────────────────────────────────────────
CREATE TABLE resp_beneficiaries (
  beneficiary_id    TEXT PRIMARY KEY,
  label             TEXT NOT NULL,           -- 'eldest', 'middle' — NOT required to be a name
  birth_year        INTEGER NOT NULL,        -- year only; full DOB is not needed
  account_id        TEXT REFERENCES accounts(account_id),
  contributions_to_date_cents INTEGER,
  cesg_received_to_date_cents INTEGER,             -- total: basic + Additional CESG
  additional_cesg_received_to_date_cents INTEGER,  -- the Additional part, when the statement shows it (migration 4)
  facts_as_of       TEXT,
  cesg_condition_met INTEGER               -- 0/1/NULL: CESG age 16–17 condition (migration 2)
);

-- ─── T4 and pay stub figures (migration 7) ──────────────────────────────────
CREATE TABLE income_slips (
  slip_id                    TEXT PRIMARY KEY,   -- hash of tax_year + payer (+ person), case ignored
  tax_year                   INTEGER NOT NULL,
  payer                      TEXT NOT NULL,      -- an employer label; no SIN, no employee number
  kind                       TEXT NOT NULL,      -- 't4' | 'pay_stub'
  covers_to                  TEXT NOT NULL,      -- pay date, or December 31 for a T4
  employment_income_cents    INTEGER NOT NULL,   -- amounts as printed, all >= 0
  income_tax_deducted_cents  INTEGER NOT NULL,
  cpp_cents                  INTEGER NOT NULL,
  cpp2_cents                 INTEGER NOT NULL,
  ei_cents                   INTEGER NOT NULL,
  ppip_cents                 INTEGER NOT NULL,
  updated_at                 TEXT NOT NULL,
  person                     TEXT                -- a label ("me", "spouse") in a household with two earners (migration 12)
);

-- ─── Recurring charge clusters (materialized by detector) ───────────────────
CREATE TABLE recurring_charges (
  recurring_id      TEXT PRIMARY KEY,
  merchant          TEXT NOT NULL,
  category          TEXT,
  cadence           TEXT NOT NULL,           -- weekly|biweekly|semi_monthly|monthly|bimonthly|quarterly|semi_annual|annual
  typical_amount_cents INTEGER NOT NULL,
  first_seen        TEXT NOT NULL,
  last_seen         TEXT NOT NULL,
  occurrences       INTEGER NOT NULL,
  appears_active    INTEGER NOT NULL,
  detected_at       TEXT NOT NULL
);

CREATE TABLE recurring_members (
  recurring_id      TEXT NOT NULL REFERENCES recurring_charges(recurring_id),
  transaction_id    TEXT NOT NULL REFERENCES transactions(id),
  PRIMARY KEY (recurring_id, transaction_id)
);

-- ─── Rows an overlapping file also holds (see "Rows two files share") ───────
CREATE TABLE shared_rows (
  batch_id          TEXT NOT NULL REFERENCES ingest_batches(batch_id),
  transaction_id    TEXT NOT NULL REFERENCES transactions(id),  -- owned by another batch
  PRIMARY KEY (batch_id, transaction_id)
);

-- ─── Schema versioning ──────────────────────────────────────────────────────
CREATE TABLE schema_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);  -- 'schema_version' => '1'
```

## Several processes, one database

Claude Desktop and another MCP client may each start a server on the same
`finance.db`. SQLite runs in WAL mode (readers never block) and every write
transaction is `BEGIN IMMEDIATE`: it takes the write lock before reading, so
it waits (up to 5 s) instead of failing when another process committed first.
Ingest makes its duplicate and overlap decisions and writes under that one
lock, so two processes ingesting the same or overlapping files store them
once. Migrations re-read the schema version under the lock, and the
pre-upgrade backup is written by whichever process gets there first.
Migration 6 changes data, not schema: it masks full account numbers in text
stored before rule 8 covered typed text (account nicknames, string facts,
beneficiary labels, user rule patterns, statement paths). Its `.pre-v5.bak`
backup still holds the unmasked text; delete it once the upgrade is checked.
`test/e2e/concurrent.test.ts` runs real processes against one file.

## Rows two files share

A transaction is stored once, under the first file that held it; a later
date-range export that overlaps skips it and notes it in `shared_rows`. The
first file therefore holds that row for both. When it is replaced or removed (`replace_batch_id`,
`remove_stored_data`), shared rows and balances pass to the later file instead
of going with it (`deleteBatch`, `src/store/repositories/batches.ts`). The
stateful and card-cycle fuzz tests check after every step that the stored rows
are exactly those of the files still stored.

## The natural key

Duplicate detection is the hardest correctness problem in statement ingestion.
Statements overlap at period boundaries, and the same file may be downloaded
twice with a different name.

```
natural_key = sha256(
  txn_date | amount_cents | normalize(raw_description) | occurrence_index
)
```

`occurrence_index` disambiguates genuinely identical same-day charges (two
$4.50 coffees at the same shop on the same day are two real transactions, not
a duplicate). It is the 0-based index of this exact tuple **within its source
statement**, which makes it stable across re-ingests of the same file.

`normalize()` applies Unicode NFC (an accented letter written as one
character or as a letter plus a combining accent is the same text), strips
whitespace runs, uppercases, and removes trailing reference numbers that some
banks vary between exports. Stored descriptions are NFC too, with invisible
format characters (zero-width, soft hyphen, bidi overrides) removed and other
control characters turned into spaces, before the card-number mask runs
(`cleanText()` in `src/ingest/mask.ts`).

### Known limitation

If a bank re-issues a corrected statement for a period already ingested, the
content hash differs and transactions may double-insert under a different
`occurrence_index`. **Mitigation:** `ingest_statement` detects period overlap
with an existing batch for the same account and returns
`status: "period_overlap"`, writing nothing until the call is repeated with an
explicit `replace_batch_id`. This must be in v1 — silent double-counting is
the worst failure mode this tool can have.

Date-range exports (CSV/OFX, `period_source = 'derived_from_rows'`) overlap
routinely, because the user picks the date range at download time. For these,
the overlapping dates are compared row by row on natural key; an exact match is
deduplicated automatically, a mismatch is a `period_overlap`. This is safe
because exports cover whole days: if both files include a date, both contain
every transaction on that date, so `occurrence_index` lines up. The full rule
is in doc 02 under `ingest_statement`.

## Transfers

A move between two of the user's own accounts is not spending. The common case
is paying the credit card from chequing: without special handling it counts
twice, once as a chequing outflow and once as each purchase on the card.

`is_transfer = 1` is set in two ways, recorded in `transfer_source`:

1. **`paired`** — the transfer detector finds two rows in *different* ingested
   accounts with equal and opposite `amount_cents`, within a matching window of
   a few days (the window is a detector setting, not a money figure). Both rows
   get `is_transfer = 1` and point at each other through `transfer_pair_id`.
   Ambiguous matches (more than one candidate) are left unpaired and reported,
   except several equal moves between the same two accounts with as many rows on
   each side: every one is a transfer whichever is matched to which, so they
   pair in date order. An e-transfer never pairs with TD's line for a move
   between its own accounts (TFR-TO, TFR-FR).
   The window is 3 days. At least one side must look like a transfer — a
   transfer category from a rule, or wording such as PAYMENT, TRANSFER, TFR —
   so two unrelated equal amounts are never paired. A row a rule put in a
   spending or income category is never paired, and neither is money out of a
   credit card unless its own wording or category says transfer. A pair takes the category
   Credit Card Payment when either side is a card, else Transfers, unless a
   rule already categorized it. Pairing re-runs after every ingest and every
   applied rule; replacing a batch unpairs its partners first. Each run undoes
   every earlier pair and matches over all rows at once, so the result does not
   depend on the order statements were ingested in (a pair made when only two
   candidates existed is undone once a third makes it ambiguous). There is no
   tie-break by bank or by nearest date: that would be a guess.
2. **`rule:<id>`** — a categorization rule assigns a category whose
   `is_transfer = 1` (Transfers, Credit Card Payment, Investments). This covers
   a payment to an account that has not been ingested yet, such as the card
   payment line on chequing before any card statement exists. The user
   corrects a missed or wrong transfer the same way, with `set_category_rule`.

Aggregates exclude transfers by default (doc 02 Conventions). A transfer to an
account the user does **not** own (e-transfer to a contractor) is not a
transfer in this sense; it is spending and keeps `is_transfer = 0`.

## Default category set

Two levels. Parent categories in bold.

**Housing** — Mortgage/Rent, Property Tax, Utilities, Home Insurance, Condo Fees, Maintenance, Moving
**Food** — Groceries, Dining, Coffee, Delivery
**Transport** — Fuel, Auto Insurance, Transit, Parking, Auto Maintenance
**Children** — Childcare, Activities, Tuition, Clothing (kids)
**Health** — Pharmacy, Dental, Vision, Practitioners *(`is_sensitive`; see doc 06 §3.1)*
**Work** — Union Dues, Home Office
**Financial** — Interest, Bank Fees, Income Tax, Insurance, Loan Payment, Transfers†, Credit Card Payment†, Investments†
**Discretionary** — Shopping, Subscriptions, Entertainment, Travel, Gifts, Fitness, Personal Care, Pets
**Giving** — Donations
**Income** — Payroll, Benefits, Refunds, Other Income
**Other** — Uncategorized, Cash Withdrawal

† `is_transfer = 1`: rows in these categories are internal moves and are
excluded from spending (see "Transfers" above).

Insurance holds life and travel policies and any whose line does not say home
or auto; Loan Payment holds car, personal and student loans (a mortgage is
Mortgage/Rent). When a version ships a category the user had already made at
the top level, theirs becomes the shipped one and moves under its parent,
unless it has sub-categories; rows and rules are tied to the name and stay. One
spelled differently only in upper or lower case ("pets") is renamed to the
shipped name with its rows and rules.

A vet or animal hospital is Pets, never Health: it is not a medical expense.
What a benefits insurer pays back ("SUN LIFE CLAIMS") is Health. Federal deposits
are recognized by the short codes banks print (CANADA FPT, CCB, PRO → Benefits;
CANADA RIT → Income Tax); the codes are common usage, not from a CRA page.

Shipped rules of equal priority apply in order of rule id, never of the date
they were added, so an upgraded database and a new one categorize alike.

Every category that `list_potential_deductions` maps to a CRA line (doc 05 §4)
exists in this set. The line numbers themselves live in the year's rules data
file (`deductions`), not in `categories.cra_line`, which stays NULL: Childcare, the four Health
leaves, Donations, Tuition, Union Dues, Home Office, Moving. A test asserts
that every category named in doc 05 §4 exists here.

`is_discretionary` is a flag on each leaf, used for arithmetic (fixed vs.
variable spend). It is a classification, not a value judgement.
