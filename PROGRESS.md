# Build progress

Working log for the build. After a break (usage limits), resume from
**Next up**. Plan and task numbers: `docs/07-roadmap.md`.

Target: all phases code-complete by **2026-12-31**.

## Next up

Phase 3: only task 3.2 is left (real figures into `src/rules/data/2026.json`:
registered limits, RESP/CESG, federal + ON tax, deduction lines, medical
threshold). Then the Phase 3 exit checks (lender schedule, RESP by hand), then
Phase 4. 3.2 needs current figures from
canada.ca / CRA pages (URL + retrieval date per figure) — the user may paste
them with their URLs to save tokens — and the user's confirmation. Never from
memory. Engines are tested against synthetic data in `test/fixtures/rules/`.

Run `npm run check` first after any break: it must be green.

## Status

### Phase 1 — Walking skeleton ✅ (code complete 2026-12-10; 144 tests)
- [x] 1.0 `git init`, `.gitattributes`, pre-commit hook (`.githooks/`, `scripts/check-private-data.mjs`), tested by staging dummy private files
- [x] 1.1 Scaffold: TS strict (+ `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), vitest, eslint (bans `any`, `parseFloat`)
- [x] 1.2 `src/money.ts` — parse/format/round/applyRate/sum; rejects double signs
- [x] 1.3 Schema (`src/store/migrations.ts`, STRICT tables + CHECKs), migration runner, repositories, default categories
- [x] 1.4 MCP server over stdio (`src/index.ts`, `src/server/register.ts`); smoke-tested over real stdio
- [x] 1.5 TD chequing CSV parser + 3 synthetic fixtures + golden files — **PROVISIONAL** until checked against real export lines
- [x] 1.6 `ingest_statement`: hash idempotency, both overlap rules, `replace_batch_id`, path safety; plus `get_ingest_report`, `list_pending_statements`
- [x] 1.7 `query_transactions`, `get_spending_summary`, `list_accounts` with transfer exclusion, sensitive redaction, coverage_warning
- [ ] Exit check with a real statement in Claude Desktop — **user**

### Phase 2 — Useful weekly ✅ (code complete 2026-12-10; 209 tests)
- [x] 2.1 TD credit card CSV parser + 3 fixtures + goldens — **PROVISIONAL** like 1.5
- [x] 2.2 Merchant normalization (`src/categorize/merchants.ts`) + alias table (`src/categorize/merchant-aliases.json`)
- [x] 2.3 Rule engine, default rules, `set_category_rule`, `recategorize`, `get_uncategorized`; categorizes on ingest
- [x] 2.4 Transfer pairing (`src/categorize/transfers.ts`); card payment not double-counted (tested)
- [x] 2.5 `get_recurring_charges` (`src/analysis/recurring.ts`), stored set drives `is_recurring`
- [x] 2.6 `get_cash_flow`, `get_coverage_gaps`, `find_anomalies`, `get_balance_history`; `coverage_warning` now also names missing months
- [ ] Exit check in Claude Desktop with real chequing + card exports — **user**

### Phase 3 — Canadian rules (in progress)
- [x] 3.1 Rules schema (`src/rules/schema.ts`), loader (`src/rules/loader.ts`), `rules_data_*` meta incl. `missing`; build copies data files
- [ ] 3.2 Real figures in `src/rules/data/2026.json` — **needs CRA pages + user confirmation**
- [x] 3.3 `upsert_account_facts`, closed fact registry (`src/facts/keys.ts`), RESP beneficiaries; migration 2
- [x] 3.4 RESP engine (`src/rules/resp.ts`), `get_resp_status` — worked examples on synthetic data; verify by hand against CRA once 3.2 is done
- [x] 3.5 RRSP/TFSA/FHSA room (`src/rules/registered.ts`), `get_registered_room`
- [x] 3.6 Mortgage engine (`src/mortgage/engine.ts`), `get_mortgage_summary`, `project_mortgage`, `get_bills` — **exit check: match a real lender schedule to the cent (user)**
- [x] 3.7 `estimate_tax` (`src/rules/tax.ts`), `list_potential_deductions`, `get_net_worth` — synthetic brackets until 3.2
- Tool count: 24 (the v1 number in doc 02).

### Phase 4 — Other banks
- [ ] 4.1 – 4.5

### Phase 5 — Release polish
- [ ] 5.1 – 5.5

## Waiting on the user

| Needed for | What |
|---|---|
| 1.5 | 2–3 lines of a TD chequing CSV export, amounts and merchant names changed |
| 1 exit | Connect the server to Claude Desktop and ask "what did I spend in November?" |
| 2.1 | Same as 1.5 for a TD Visa CSV export |
| 3.2 | Confirm the CRA figures fetched for `2026.json` / `2027.json` |
| 3.6 | A page of your lender's amortization schedule (balance, rate, payment) |
| all | OK to commit (last commit: cf0b584, Phase 1) |

## Decisions made during the build

- **Hooks:** plain git hook via `core.hooksPath` (no husky — one fewer dependency). `npm install` sets it through the `prepare` script.
- **Migrations as TS strings**, not `schema.sql`, so the build needs no asset copying.
- **STRICT tables**: SQLite enforces integer cents; doc 03 updated.
- **Metadata timestamps** (`created_at`, `ingested_at`, …) are ISO-8601 UTC strings with time. Rule 4 (dates as `YYYY-MM-DD`) applies to financial dates; these are audit metadata.
- **`cra_line` left NULL** until Phase 3 fills it from verified CRA data — not from memory.
- **Deterministic ids:** `batch_id = b_ + sha256(file)[0:16]`, `txn id = t_ + sha256(account|natural_key)[0:20]`, account id `td-chequing[-mask]`.
- **Detection ties:** TD chequing and card CSVs share a shape, so detection uses the filename as a hint; a tie returns `needs_bank`. Naming both `bank` and `format` forces the parser even on a damaged file.
- **Failed rows** stored in `ingest_batches.failed_rows_json` for `get_ingest_report`.
- **`@modelcontextprotocol/sdk`** ships HTTP transports (express) as dependencies; only stdio is used. The no-network test (5.1) is the guarantee.
- **Rule priorities:** user 100 < keyword defaults 200 < alias defaults 300 (lower wins; newest wins among equals). Default rules are re-seeded on start and never overwrite user rules.
- **Rule-based transfers:** a rule that lands on a transfer category sets `is_transfer`, so the card payment on chequing is excluded before the card is ingested.
- **Pairing safeguards:** 3-day window, transfer wording or category on one side, unique match both ways; ambiguous candidates are counted, not paired.
- **Recurring "now"** is the last date with data per account, not the clock, so an old export does not make everything look cancelled.
- **`coverage_warning` shape** changed to `{ codes, message, batches, missing_months }` (doc 02 updated).
- **Rules loader lives in `src/rules/loader.ts`** (not `data/index.ts`) so the no-hardcoded-figures scan covers it; data files are copied to dist by `scripts/copy-rules-data.mjs`.
- **CESG "contribution for max grant"** uses the exact share (no credit for rounding up): 20% of the answer is at least the grant.
- **Family RESP plans:** observed contributions are never split between beneficiaries; reported as unallocated.
- **Worktrees under `.claude/worktrees/`** are gitignored and ignored by eslint (tsconfigRootDir pinned).
- **Tax data shape:** `tax.federal` / `tax.provincial.<PROV>` with brackets, credit rate, BPA phase-down, employment amount, surtax, health premium; deduction CRA lines live in the data file, not `categories.cra_line`.
- **Mortgage rounding residual:** payment rounded to the cent; a small extra final payment clears the residual (lender convention to be confirmed with a real schedule).
- **`balance_cents` fact** writes a `user_stated` balance; owed balances must be negative.
- **Overlap comparison is per stored batch**, so an export spanning two batches with a gap between them is handled (bug found and fixed during 1.6).

## Connecting to Claude Desktop (for the Phase 1 exit check)

1. `npm run build`
2. Add to `%APPDATA%\Claude\claude_desktop_config.json`:
   ```json
   {
     "mcpServers": {
       "canadian-finance": {
         "command": "node",
         "args": ["C:\\codebase\\mcp-canadian-finance\\dist\\index.js", "--home", "C:\\codebase\\mcp-canadian-finance"]
       }
     }
   }
   ```
3. Restart Claude Desktop. Put a TD export in `statements\inbox\` and ask it to ingest and summarize.
