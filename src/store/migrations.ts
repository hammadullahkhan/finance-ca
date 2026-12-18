/**
 * Schema migrations (doc 03). Kept as TypeScript strings rather than .sql
 * files so the build needs no asset copying.
 *
 * Every table is STRICT: SQLite rejects a REAL in an INTEGER column, so the
 * "money is integer cents" rule is enforced by the database, not only by
 * review. CHECKs enforce date shape, sign-independent invariants and the
 * 4-digit mask rule.
 */
import type Database from 'better-sqlite3';
import { maskLongNumbers } from '../ingest/mask.js';
import { userRuleId } from '../categorize/engine.js';

const DATE = (col: string): string =>
  `CHECK (${col} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]')`;
const OPT_DATE = (col: string): string =>
  `CHECK (${col} IS NULL OR ${col} GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]')`;

export interface Migration {
  version: number;
  description: string;
  sql: string;
  /** Rebuilds a table other tables reference: run with foreign keys off, then checked. */
  rebuildsTables?: boolean;
  /** A data change SQL cannot express, run after `sql` in the same transaction. */
  run?: (db: Database.Database) => void;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: 'initial schema (doc 03)',
    sql: `
CREATE TABLE accounts (
  account_id   TEXT PRIMARY KEY,
  institution  TEXT NOT NULL,
  kind         TEXT NOT NULL,
  nickname     TEXT,
  currency     TEXT NOT NULL DEFAULT 'CAD',
  mask         TEXT,
  opened_date  TEXT,
  closed_date  TEXT,
  created_at   TEXT NOT NULL,
  CHECK (kind IN ('chequing','savings','credit_card','line_of_credit','mortgage',
                  'rrsp','tfsa','resp','fhsa','non_registered','other')),
  CHECK (mask IS NULL OR mask GLOB '[0-9][0-9][0-9][0-9]'),
  ${OPT_DATE('opened_date')},
  ${OPT_DATE('closed_date')}
) STRICT;

CREATE TABLE categories (
  name              TEXT PRIMARY KEY,
  parent            TEXT REFERENCES categories(name),
  is_discretionary  INTEGER NOT NULL DEFAULT 1 CHECK (is_discretionary IN (0,1)),
  is_transfer       INTEGER NOT NULL DEFAULT 0 CHECK (is_transfer IN (0,1)),
  is_sensitive      INTEGER NOT NULL DEFAULT 0 CHECK (is_sensitive IN (0,1)),
  cra_line          TEXT,
  created_at        TEXT NOT NULL
) STRICT;

CREATE TABLE category_rules (
  rule_id          TEXT PRIMARY KEY,
  match_type       TEXT NOT NULL CHECK (match_type IN ('merchant_exact','merchant_contains','description_regex')),
  pattern          TEXT NOT NULL,
  category         TEXT NOT NULL REFERENCES categories(name),
  priority         INTEGER NOT NULL DEFAULT 100,
  is_user_defined  INTEGER NOT NULL DEFAULT 1 CHECK (is_user_defined IN (0,1)),
  created_at       TEXT NOT NULL
) STRICT;

CREATE TABLE ingest_batches (
  batch_id               TEXT PRIMARY KEY,
  account_id             TEXT NOT NULL REFERENCES accounts(account_id),
  source_path            TEXT NOT NULL,
  source_sha256          TEXT NOT NULL UNIQUE,
  parser_id              TEXT NOT NULL,
  parser_version         INTEGER NOT NULL,
  period_from            TEXT,
  period_to              TEXT,
  period_source          TEXT NOT NULL CHECK (period_source IN ('statement','derived_from_rows')),
  opening_balance_cents  INTEGER,
  closing_balance_cents  INTEGER,
  balance_reconciles     INTEGER NOT NULL CHECK (balance_reconciles IN (0,1)),
  rows_parsed            INTEGER NOT NULL,
  rows_inserted          INTEGER NOT NULL,
  rows_failed            INTEGER NOT NULL,
  warnings_json          TEXT NOT NULL DEFAULT '[]',
  failed_rows_json       TEXT NOT NULL DEFAULT '[]',
  ingested_at            TEXT NOT NULL,
  ${OPT_DATE('period_from')},
  ${OPT_DATE('period_to')}
) STRICT;

CREATE TABLE transactions (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(account_id),
  batch_id          TEXT NOT NULL REFERENCES ingest_batches(batch_id),
  txn_date          TEXT NOT NULL,
  posted_date       TEXT,
  amount_cents      INTEGER NOT NULL,
  raw_description   TEXT NOT NULL,
  merchant          TEXT,
  category          TEXT REFERENCES categories(name),
  category_source   TEXT,
  is_transfer       INTEGER NOT NULL DEFAULT 0 CHECK (is_transfer IN (0,1)),
  transfer_pair_id  TEXT REFERENCES transactions(id),
  transfer_source   TEXT,
  natural_key       TEXT NOT NULL,
  UNIQUE (account_id, natural_key),
  ${DATE('txn_date')},
  ${OPT_DATE('posted_date')}
) STRICT;

CREATE INDEX idx_txn_date      ON transactions(txn_date);
CREATE INDEX idx_txn_acct_date ON transactions(account_id, txn_date);
CREATE INDEX idx_txn_category  ON transactions(category, txn_date);
CREATE INDEX idx_txn_merchant  ON transactions(merchant);
CREATE INDEX idx_txn_batch     ON transactions(batch_id);

CREATE TABLE balances (
  account_id     TEXT NOT NULL REFERENCES accounts(account_id),
  as_of_date     TEXT NOT NULL,
  balance_cents  INTEGER NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('statement','user_stated')),
  batch_id       TEXT REFERENCES ingest_batches(batch_id),
  PRIMARY KEY (account_id, as_of_date, source),
  ${DATE('as_of_date')}
) STRICT;

CREATE TABLE account_facts (
  account_id  TEXT NOT NULL REFERENCES accounts(account_id),
  fact_key    TEXT NOT NULL,
  fact_value  TEXT NOT NULL,
  value_type  TEXT NOT NULL CHECK (value_type IN ('int_cents','percent','date','string','enum')),
  source      TEXT NOT NULL CHECK (source IN ('user_stated','document')),
  as_of_date  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (account_id, fact_key),
  ${DATE('as_of_date')}
) STRICT;

CREATE TABLE resp_beneficiaries (
  beneficiary_id               TEXT PRIMARY KEY,
  label                        TEXT NOT NULL,
  birth_year                   INTEGER NOT NULL,
  account_id                   TEXT REFERENCES accounts(account_id),
  contributions_to_date_cents  INTEGER,
  cesg_received_to_date_cents  INTEGER,
  facts_as_of                  TEXT,
  ${OPT_DATE('facts_as_of')}
) STRICT;

CREATE TABLE recurring_charges (
  recurring_id          TEXT PRIMARY KEY,
  merchant              TEXT NOT NULL,
  category              TEXT,
  cadence               TEXT NOT NULL CHECK (cadence IN ('weekly','biweekly','monthly','quarterly','annual')),
  typical_amount_cents  INTEGER NOT NULL,
  first_seen            TEXT NOT NULL,
  last_seen             TEXT NOT NULL,
  occurrences           INTEGER NOT NULL,
  appears_active        INTEGER NOT NULL CHECK (appears_active IN (0,1)),
  detected_at           TEXT NOT NULL,
  ${DATE('first_seen')},
  ${DATE('last_seen')}
) STRICT;

CREATE TABLE recurring_members (
  recurring_id    TEXT NOT NULL REFERENCES recurring_charges(recurring_id) ON DELETE CASCADE,
  transaction_id  TEXT NOT NULL REFERENCES transactions(id) ON DELETE CASCADE,
  PRIMARY KEY (recurring_id, transaction_id)
) STRICT;
`,
  },
  {
    version: 2,
    description: "account_facts gains value_type 'int' (counts such as amortization months); RESP beneficiaries record the CESG age-16/17 condition",
    sql: `
CREATE TABLE account_facts_v2 (
  account_id  TEXT NOT NULL REFERENCES accounts(account_id),
  fact_key    TEXT NOT NULL,
  fact_value  TEXT NOT NULL,
  value_type  TEXT NOT NULL CHECK (value_type IN ('int_cents','int','percent','date','string','enum','bool')),
  source      TEXT NOT NULL CHECK (source IN ('user_stated','document')),
  as_of_date  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (account_id, fact_key),
  ${DATE('as_of_date')}
) STRICT;
INSERT INTO account_facts_v2 SELECT * FROM account_facts;
DROP TABLE account_facts;
ALTER TABLE account_facts_v2 RENAME TO account_facts;

ALTER TABLE resp_beneficiaries ADD COLUMN cesg_condition_met INTEGER CHECK (cesg_condition_met IS NULL OR cesg_condition_met IN (0,1));
`,
  },
  {
    version: 3,
    description: 'ingest_batches.balance_reconciles may be NULL: the format carries no opening balance, so it cannot be checked (OFX)',
    rebuildsTables: true,
    sql: `
CREATE TABLE ingest_batches_v3 (
  batch_id               TEXT PRIMARY KEY,
  account_id             TEXT NOT NULL REFERENCES accounts(account_id),
  source_path            TEXT NOT NULL,
  source_sha256          TEXT NOT NULL UNIQUE,
  parser_id              TEXT NOT NULL,
  parser_version         INTEGER NOT NULL,
  period_from            TEXT,
  period_to              TEXT,
  period_source          TEXT NOT NULL CHECK (period_source IN ('statement','derived_from_rows')),
  opening_balance_cents  INTEGER,
  closing_balance_cents  INTEGER,
  balance_reconciles     INTEGER CHECK (balance_reconciles IS NULL OR balance_reconciles IN (0,1)),
  rows_parsed            INTEGER NOT NULL,
  rows_inserted          INTEGER NOT NULL,
  rows_failed            INTEGER NOT NULL,
  warnings_json          TEXT NOT NULL DEFAULT '[]',
  failed_rows_json       TEXT NOT NULL DEFAULT '[]',
  ingested_at            TEXT NOT NULL,
  ${OPT_DATE('period_from')},
  ${OPT_DATE('period_to')}
) STRICT;
INSERT INTO ingest_batches_v3 SELECT * FROM ingest_batches;
DROP TABLE ingest_batches;
ALTER TABLE ingest_batches_v3 RENAME TO ingest_batches;
CREATE INDEX IF NOT EXISTS idx_batches_account ON ingest_batches(account_id);
`,
  },
  {
    version: 4,
    description: 'resp_beneficiaries.additional_cesg_received_to_date_cents: Additional CESG never carries forward, so carry-forward is computed on basic CESG only',
    sql: `
ALTER TABLE resp_beneficiaries ADD COLUMN additional_cesg_received_to_date_cents INTEGER
  CHECK (additional_cesg_received_to_date_cents IS NULL OR additional_cesg_received_to_date_cents >= 0);
`,
  },
  {
    version: 5,
    description: "balances.source may be 'statement_month_end': month ends inside a reconciled statement, derived from its closing balance",
    rebuildsTables: true,
    sql: `
CREATE TABLE balances_v5 (
  account_id     TEXT NOT NULL REFERENCES accounts(account_id),
  as_of_date     TEXT NOT NULL,
  balance_cents  INTEGER NOT NULL,
  source         TEXT NOT NULL CHECK (source IN ('statement','statement_month_end','user_stated')),
  batch_id       TEXT REFERENCES ingest_batches(batch_id),
  PRIMARY KEY (account_id, as_of_date, source),
  ${DATE('as_of_date')}
) STRICT;
INSERT INTO balances_v5 SELECT * FROM balances;
DROP TABLE balances;
ALTER TABLE balances_v5 RENAME TO balances;
`,
  },
  {
    version: 6,
    description: 'mask full account numbers in text typed before rule 8 covered it: nicknames, string facts, beneficiary labels, rule patterns, stored statement paths',
    sql: '',
    run: (db) => {
      const mask = (table: string, key: string, column: string, where = '1 = 1'): void => {
        const rows = db.prepare(`SELECT ${key} AS k, ${column} AS v FROM ${table} WHERE ${column} IS NOT NULL AND ${where}`).all() as { k: string | number; v: string }[];
        const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${key} = ?`);
        for (const r of rows) {
          const masked = maskLongNumbers(r.v);
          if (masked !== r.v) update.run(masked, r.k);
        }
      };
      mask('accounts', 'account_id', 'nickname');
      mask('account_facts', 'rowid', 'fact_value', "value_type = 'string'");
      mask('resp_beneficiaries', 'beneficiary_id', 'label');
      // A user rule's id is a hash of its pattern (set_category_rule), and transactions name the rule that set their
      // category. A masked pattern gets the id set_category_rule would now give it, so adding the same rule again
      // updates it rather than adding a twin; if that id already exists the two are one rule.
      const rules = db.prepare(`SELECT rule_id, match_type, pattern, category FROM category_rules WHERE is_user_defined = 1`).all() as {
        rule_id: string;
        match_type: string;
        pattern: string;
        category: string;
      }[];
      for (const r of rules) {
        const masked = maskLongNumbers(r.pattern);
        if (masked === r.pattern) continue;
        const id = userRuleId(r.match_type, masked, r.category);
        if (db.prepare(`SELECT 1 FROM category_rules WHERE rule_id = ?`).get(id)) db.prepare(`DELETE FROM category_rules WHERE rule_id = ?`).run(r.rule_id);
        else db.prepare(`UPDATE category_rules SET rule_id = ?, pattern = ? WHERE rule_id = ?`).run(id, masked, r.rule_id);
        db.prepare(`UPDATE transactions SET category_source = ? WHERE category_source = ?`).run(`rule:${id}`, `rule:${r.rule_id}`);
        db.prepare(`UPDATE transactions SET transfer_source = ? WHERE transfer_source = ?`).run(`rule:${id}`, `rule:${r.rule_id}`);
      }
      mask('ingest_batches', 'batch_id', 'source_path');
    },
  },
  {
    version: 7,
    description: 'income_slips: T4 and pay stub figures (gross pay and deductions), which no bank statement shows',
    sql: `
CREATE TABLE income_slips (
  slip_id                    TEXT PRIMARY KEY,
  tax_year                   INTEGER NOT NULL,
  payer                      TEXT NOT NULL,
  kind                       TEXT NOT NULL CHECK (kind IN ('t4','pay_stub')),
  covers_to                  TEXT NOT NULL,
  employment_income_cents    INTEGER NOT NULL CHECK (employment_income_cents >= 0),
  income_tax_deducted_cents  INTEGER NOT NULL CHECK (income_tax_deducted_cents >= 0),
  cpp_cents                  INTEGER NOT NULL CHECK (cpp_cents >= 0),
  cpp2_cents                 INTEGER NOT NULL CHECK (cpp2_cents >= 0),
  ei_cents                   INTEGER NOT NULL CHECK (ei_cents >= 0),
  ppip_cents                 INTEGER NOT NULL CHECK (ppip_cents >= 0),
  updated_at                 TEXT NOT NULL,
  ${DATE('covers_to')}
) STRICT;
`,
  },
  {
    version: 8,
    description: "accounts.kind may be 'loan': a car, personal or student loan had to be stored as 'other', where an amount owed typed as a positive number counted as an asset",
    rebuildsTables: true,
    sql: `
CREATE TABLE accounts_v8 (
  account_id   TEXT PRIMARY KEY,
  institution  TEXT NOT NULL,
  kind         TEXT NOT NULL,
  nickname     TEXT,
  currency     TEXT NOT NULL DEFAULT 'CAD',
  mask         TEXT,
  opened_date  TEXT,
  closed_date  TEXT,
  created_at   TEXT NOT NULL,
  CHECK (kind IN ('chequing','savings','credit_card','line_of_credit','mortgage','loan',
                  'rrsp','tfsa','resp','fhsa','non_registered','other')),
  CHECK (mask IS NULL OR mask GLOB '[0-9][0-9][0-9][0-9]'),
  ${OPT_DATE('opened_date')},
  ${OPT_DATE('closed_date')}
) STRICT;
INSERT INTO accounts_v8 SELECT account_id, institution, kind, nickname, currency, mask, opened_date, closed_date, created_at FROM accounts;
DROP TABLE accounts;
ALTER TABLE accounts_v8 RENAME TO accounts;
`,
  },
  {
    version: 9,
    description: "category_rules.match_type may be 'transaction_id': a category for one transaction, where a rule on its merchant would move every other one too",
    rebuildsTables: true,
    sql: `
CREATE TABLE category_rules_v9 (
  rule_id          TEXT PRIMARY KEY,
  match_type       TEXT NOT NULL CHECK (match_type IN ('merchant_exact','merchant_contains','description_regex','transaction_id')),
  pattern          TEXT NOT NULL,
  category         TEXT NOT NULL REFERENCES categories(name),
  priority         INTEGER NOT NULL DEFAULT 100,
  is_user_defined  INTEGER NOT NULL DEFAULT 1 CHECK (is_user_defined IN (0,1)),
  created_at       TEXT NOT NULL
) STRICT;
INSERT INTO category_rules_v9 SELECT rule_id, match_type, pattern, category, priority, is_user_defined, created_at FROM category_rules;
DROP TABLE category_rules;
ALTER TABLE category_rules_v9 RENAME TO category_rules;
`,
  },
  {
    version: 10,
    description:
      'shared_rows: which stored transactions a later overlapping file also holds. It was worked out from the dates both files cover, which is wrong once files are matched by running balance (a card file cut in the middle of a day)',
    sql: `
CREATE TABLE shared_rows (
  batch_id        TEXT NOT NULL REFERENCES ingest_batches(batch_id),
  transaction_id  TEXT NOT NULL REFERENCES transactions(id),
  PRIMARY KEY (batch_id, transaction_id)
) STRICT;
CREATE INDEX idx_shared_rows_transaction ON shared_rows(transaction_id);
INSERT INTO shared_rows
  SELECT o.batch_id, t.id
  FROM ingest_batches o
  JOIN transactions t ON t.account_id = o.account_id AND t.txn_date BETWEEN o.period_from AND o.period_to
  JOIN ingest_batches b ON b.batch_id = t.batch_id AND b.rowid < o.rowid
  WHERE EXISTS (SELECT 1 FROM json_each(o.warnings_json) w WHERE json_extract(w.value, '$.code') = 'period_overlap_deduplicated');
`,
  },
  {
    version: 11,
    description: 'recurring_charges.cadence: twice a month (was counted as every two weeks), every two months and every six months (were not found at all)',
    rebuildsTables: true,
    sql: `
CREATE TABLE recurring_charges_v11 (
  recurring_id          TEXT PRIMARY KEY,
  merchant              TEXT NOT NULL,
  category              TEXT,
  cadence               TEXT NOT NULL CHECK (cadence IN ('weekly','biweekly','semi_monthly','monthly','bimonthly','quarterly','semi_annual','annual')),
  typical_amount_cents  INTEGER NOT NULL,
  first_seen            TEXT NOT NULL,
  last_seen             TEXT NOT NULL,
  occurrences           INTEGER NOT NULL,
  appears_active        INTEGER NOT NULL CHECK (appears_active IN (0,1)),
  detected_at           TEXT NOT NULL,
  ${DATE('first_seen')},
  ${DATE('last_seen')}
) STRICT;
INSERT INTO recurring_charges_v11 SELECT * FROM recurring_charges;
DROP TABLE recurring_charges;
ALTER TABLE recurring_charges_v11 RENAME TO recurring_charges;
`,
  },
  {
    version: 12,
    description: 'income_slips.person: whose slip it is. Two people with one employer had one record, the second replacing the first',
    sql: `ALTER TABLE income_slips ADD COLUMN person TEXT;`,
  },
  {
    version: 13,
    description: 'batch_pages: further files one statement was read from (pages photographed apart), so each counts as stored',
    sql: `
CREATE TABLE batch_pages (
  sha256    TEXT PRIMARY KEY,
  batch_id  TEXT NOT NULL REFERENCES ingest_batches(batch_id)
) STRICT;
`,
  },
  {
    version: 14,
    description: "documents: receipts and bills read by the assistant; document_files: files stored as something other than a statement (a T4, a notice of assessment, a receipt), so the inbox counts them",
    sql: `
CREATE TABLE documents (
  document_id   TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN ('receipt','bill')),
  doc_date      TEXT NOT NULL,
  payee         TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents >= 0),
  category      TEXT,
  due_date      TEXT,
  source_path   TEXT,
  created_at    TEXT NOT NULL,
  ${DATE('doc_date')},
  ${OPT_DATE('due_date')}
) STRICT;
CREATE TABLE document_files (
  sha256       TEXT PRIMARY KEY,
  stored_as    TEXT NOT NULL,
  source_path  TEXT NOT NULL,
  stored_at    TEXT NOT NULL
) STRICT;
`,
  },
  {
    version: 15,
    description: 'income_slips.rpp_cents, union_dues_cents: T4 boxes 20 and 44, deducted from income (CRA lines 20700, 21200)',
    sql: `
ALTER TABLE income_slips ADD COLUMN rpp_cents INTEGER NOT NULL DEFAULT 0 CHECK (rpp_cents >= 0);
ALTER TABLE income_slips ADD COLUMN union_dues_cents INTEGER NOT NULL DEFAULT 0 CHECK (union_dues_cents >= 0);
`,
  },
];
