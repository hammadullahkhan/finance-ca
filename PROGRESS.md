# Build progress

Working log for the build. After a break (usage limits), resume from
**Next up**. Plan and task numbers: `docs/07-roadmap.md`.

Target: all phases code-complete by **2026-12-31**.

## Next up

Phase 2, task 2.1 (TD credit card CSV parser). Before that, if the user has
sent sample lines: verify 1.5 against them (see "Waiting on the user").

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

### Phase 2 — Useful weekly
- [ ] 2.1 TD credit card CSV parser
- [ ] 2.2 Merchant normalization + alias table
- [ ] 2.3 Categorization engine, default rules, `set_category_rule`, `recategorize`, `get_uncategorized`
- [ ] 2.4 Transfer detection
- [ ] 2.5 `get_recurring_charges`
- [ ] 2.6 `get_cash_flow`, `get_coverage_gaps`, `find_anomalies`

### Phase 3 — Canadian rules
- [ ] 3.1 – 3.7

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
| all | OK to commit (nothing is committed yet) |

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
