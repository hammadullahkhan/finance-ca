# Changelog

All notable changes. Versions follow [Semantic Versioning](https://semver.org/):
a parser layout fix is a patch, a new tool or parser a minor, a changed tool
contract a major. Parser output changes also bump that parser's `version`.

## [Unreleased]

### Added
- Month-end balances inside a reconciled statement, derived from its closing balance
  (`get_balance_history` source `statement_month_end`; migration 5). A 12-month export now gives
  12 points instead of 1, and `get_net_worth` at a past month end uses them.
- `--help` and `--version`; SECURITY.md (private vulnerability reporting).
- Tangerine chequing CSV parser (`tangerine-chequing-csv`), PROVISIONAL like the other bank layouts.
- Rules data for tax year 2027 (`src/rules/data/2027.json`), from canada.ca.
- `additional_cesg_received_to_date_cents` on RESP beneficiaries (`upsert_account_facts`, `get_resp_status`).
- Before migrating an existing database, the server writes a consistent copy to
  `data/finance.db.pre-v<N>.bak`.
- `too_large` on each `list_pending_statements` entry (see Fixed).
- End-to-end test of the built server over real stdio (`npm run test:e2e`, run in CI).
- Parser robustness test: every parser against mutated copies of every fixture (`test/parsers/robustness.test.ts`).
- Docs drift test: doc 02 and the README must match the registered tools and their parameters.
- Privacy sweep: every tool, default arguments, no health merchant; with `redact_merchants`, no merchant at all.
- Invariant tests: write tools idempotent, ingest order-independent, replace = fresh, overlapping exports = one export, spending = cash flow = rows.
- Tool-input probe: every tool against boundary and adversarial arguments (`test/tool-inputs.test.ts`).

### Changed
- Ingest is about twice as fast (60,000 rows: 5.9 s → 2.8 s): the row insert is prepared once per database.
- Tool results are compact JSON instead of indented: about 26% less of the model's context per
  response, same content.

### Fixed
- A CSV quoting error repeated the offending field ("value is \"REXALL …\"") in the ingest error and the
  failed row's reason, which no redaction covers. Quoted text is now withheld; the reason and line stay.
- `get_ingest_report` returned a failed row's raw line as is, so a pharmacy line that failed to parse
  showed the merchant despite health redaction (and despite `redact_merchants`). Failed lines are now
  categorized when read and withheld when sensitive; `include_sensitive_detail` shows them. The redaction
  sweep had never swept this tool (or the mortgage tools, or room): it now fails if any tool call errors.
- An unexpected tool error was logged to stderr as a whole object, which prints its properties and its
  cause: a CSV parse error carries the offending row (merchant, any card number). MCP hosts keep stderr on
  disk. Errors are now logged as name, masked message and stack frames only (`src/log.ts`).
- Two server processes on one database (e.g. Claude Desktop and a CLI client) could fail when ingesting
  the same file at once (`UNIQUE constraint failed`) or when both upgraded an older database. Ingest now
  decides and writes under one `BEGIN IMMEDIATE` lock, every write transaction is immediate, and
  migrations and the pre-upgrade backup tolerate another process doing them first.
- Tool inputs had no size limits: 40,000 account ids failed inside SQLite ("too many SQL variables"), and a
  1 MB category name was stored and returned by every `list_categories`. Ids are now at most 100
  characters, lists 200 items, category names 60, text filters and patterns 200, string facts 100.
- A `description_regex` rule such as `(a+)+# Changelog

All notable changes. Versions follow [Semantic Versioning](https://semver.org/):
a parser layout fix is a patch, a new tool or parser a minor, a changed tool
contract a major. Parser output changes also bump that parser's `version`.

## [Unreleased]

### Added
- Month-end balances inside a reconciled statement, derived from its closing balance
  (`get_balance_history` source `statement_month_end`; migration 5). A 12-month export now gives
  12 points instead of 1, and `get_net_worth` at a past month end uses them.
- `--help` and `--version`; SECURITY.md (private vulnerability reporting).
- Tangerine chequing CSV parser (`tangerine-chequing-csv`), PROVISIONAL like the other bank layouts.
- Rules data for tax year 2027 (`src/rules/data/2027.json`), from canada.ca.
- `additional_cesg_received_to_date_cents` on RESP beneficiaries (`upsert_account_facts`, `get_resp_status`).
- Before migrating an existing database, the server writes a consistent copy to
  `data/finance.db.pre-v<N>.bak`.
- `too_large` on each `list_pending_statements` entry (see Fixed).
- End-to-end test of the built server over real stdio (`npm run test:e2e`, run in CI).
- Parser robustness test: every parser against mutated copies of every fixture (`test/parsers/robustness.test.ts`).
- Docs drift test: doc 02 and the README must match the registered tools and their parameters.
- Privacy sweep: every tool, default arguments, no health merchant; with `redact_merchants`, no merchant at all.
- Invariant tests: write tools idempotent, ingest order-independent, replace = fresh, overlapping exports = one export, spending = cash flow = rows.
- Tool-input probe: every tool against boundary and adversarial arguments (`test/tool-inputs.test.ts`).

### Changed
- Ingest is about twice as fast (60,000 rows: 5.9 s → 2.8 s): the row insert is prepared once per database.
- Tool results are compact JSON instead of indented: about 26% less of the model's context per
  response, same content.

 could hang the server (26 characters: 10 s, exponential),
  and being stored it ran again on every ingest and start. User patterns now run on V8's linear-time
  regex engine; backreferences and lookaround are refused (a stored rule using them is skipped).
- A file of junk rows stored every failed row whole (200k rows: 19 MB) and `get_ingest_report` returned
  them all; now the first 100 are kept (`failed_rows_truncated`), each line at most 200 characters.
  Descriptions over 200 characters are shortened at ingest (`description_truncated`).
- `ingest_statement` answered "file not found" for a missing path outside the statements directory and
  "outside" for an existing one, so a caller could probe which files exist; both now say "outside". A
  file whose name starts with `..` inside the directory is no longer refused.
- RRSP early-year attribution counted 60 days, but CRA publishes a date and moves it off weekends: a
  contribution on March 2, 2026 (the 2025-year deadline) lost `attributable_to_years`. Rules data now
  holds `prior_year_contribution_deadline` per year, sourced from canada.ca (data 2026.2, 2027.2).
- `get_uncategorized` listed tied groups and sample descriptions in the order rows were ingested;
  ties now sort by merchant and description. Spending summary, bills and overlapping-batch lookups
  gained explicit final tie-breaks.
- `coverage_warning` was missing from five tools that depend on statements: `get_bills`, `get_net_worth`,
  `get_balance_history`, and — where a missed contribution makes room read too high — `get_registered_room`
  and `get_resp_status`.
- Transfer pairing depended on ingest order: a pair made while only two candidates existed was
  kept after a later statement made it ambiguous, so the same files gave different results in a
  different order. Pairing is now recomputed over all rows on every run.
- Repeating `upsert_account_facts` with a beneficiary given by label and birth year failed
  ("already exists"), although the tool is announced as idempotent; it now updates that beneficiary.
- A full account or card number could be stored and shown: in an OFX failed row holding a
  `<BANKACCTTO>` block, or in a TD description or failed row with a space-separated card number.
  The pipeline now masks any run of 7+ digits to its last 4 before storing.
- With `redact_merchants` on, `get_uncategorized` still showed merchant names and sample bank
  descriptions; they are now withheld (`redacted: true` on each group, a new field).
- A malformed or misspelt `config/settings.json` failed startup with a stack trace; it now names
  the file and each problem. `province` must be one of the 13 province and territory codes.
- A misspelt command-line option (e.g. `--hmoe`) was ignored and the server used the current
  directory, creating a database there; unknown options now stop it with exit code 2.
- RESP carry-forward room counted Additional CESG as used grant room; it now counts basic CESG only,
  and this year's Additional CESG is capped by the shared $7,200 lifetime limit.
- The server reported version 0.0.0 to clients; it now reports the package version.
- Write tools now carry `idempotentHint: true`.
- `find_anomalies` was quadratic in the history size (124 s at 60,000 rows); now 0.4 s, same output.
- The RBC, Scotiabank, BMO and CIBC CSV parsers let the CSV library's own error escape on a file
  with an unclosed quote; they now refuse it as "file is not valid CSV", like the TD parsers.
- Money inputs (tool arguments and `int_cents` facts) are capped at 10,000,000,000,000 cents in
  magnitude. A near-`MAX_SAFE_INTEGER` value made `estimate_tax` fail with an internal error; it is
  now refused as invalid input. Date facts must be real calendar dates (`2026-02-30` was accepted).
- The same PDF ingested by parallel tool calls: one landed, the others answered `period_overlap`
  (inviting a needless `replace_batch_id`). They now answer `already_ingested`. Nothing was ever
  double-counted. Category rules are now read after the PDF is read, not before.
- A database written by a newer version was opened and written to by an older one; it is now
  refused at startup with a message to upgrade, and left unchanged.
- `ingest_statement` with a folder path failed with a raw file-system error; it now says "not a file".
- A file over 50 MiB is no longer read into memory: `ingest_statement` refuses it and
  `list_pending_statements` lists it with `too_large: true` (`false` for other files).

## [0.1.0] — not yet published

First public version. Local only: no network access at runtime.

### Tools (24)
- Ingestion: `list_pending_statements`, `ingest_statement`, `get_ingest_report`
- Accounts: `list_accounts`, `get_balance_history`, `get_coverage_gaps`
- Spending: `query_transactions`, `get_spending_summary`, `get_recurring_charges`, `find_anomalies`, `get_cash_flow`
- Categories: `list_categories`, `get_uncategorized`, `set_category_rule`, `recategorize`
- Home: `get_mortgage_summary`, `project_mortgage`, `get_bills`
- Registered accounts and tax: `get_registered_room`, `get_resp_status`, `estimate_tax`, `list_potential_deductions`
- Facts: `upsert_account_facts`
- Overview: `get_net_worth`

### Statement formats
- TD chequing CSV, TD Visa CSV, TD Visa PDF
- RBC, Scotiabank, BMO, CIBC chequing and card CSV
- Generic OFX / QFX (any institution, any account kind)
- Every bank layout except OFX is **provisional**: written without a real
  export to check against. Corrections via the "Statement format" issue form.

### Known gaps
- Rules data (`src/rules/data/2026.json`) is not yet populated from CRA sources;
  registered-room and tax tools report `rules_data_status: "missing"` until it is.
- No OCR: scanned PDFs without a text layer are refused.
- Tax estimate: federal plus provinces present in the rules data; only Ontario is tested.
