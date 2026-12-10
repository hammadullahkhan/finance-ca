# Changelog

All notable changes. Versions follow [Semantic Versioning](https://semver.org/):
a parser layout fix is a patch, a new tool or parser a minor, a changed tool
contract a major. Parser output changes also bump that parser's `version`.

## [Unreleased]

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
