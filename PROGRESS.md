# Build progress

Working log for the build. After a break (usage limits), resume from
**Next up**. Plan and task numbers: `docs/07-roadmap.md`.

Target: all phases code-complete by **2026-12-31**.

## Next up

All five phases are code-complete (0.1.0, not published); rules data for 2026
and 2027 is in. What is left is blocked on the user: a spot-check of the rules
figures, the Phase 3 exit checks, real (altered) export lines to confirm the
PROVISIONAL parsers, the Claude Desktop check, README screenshots, and the OK
to `npm publish`. Meanwhile, unblocked hardening is done (items 5.x below):
end-to-end and multi-process tests, invariant sweeps (order, replace, overlap,
cross-tool, coverage_warning, redaction incl. failed rows), stateful fuzz,
hostile-input bounds, linear-time user regex, stderr and error-text privacy,
calendar edges, CRA-dated RRSP deadline. Further work needs real export lines.

Commits: local commits without asking (user, 2026-12-10); pushes need the
user's OK, at most once a day.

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
- [x] 3.2 `src/rules/data/2026.json` from canada.ca (10 sources, retrieved 2026-12-10), `test/rules-data-2026.test.ts` worked example — owner spot-check pending. Caveat: Ontario Health Premium bands come from the 2027 T4127 edition (no 2026-dated CRA table found)
- [x] 3.2b `src/rules/data/2027.json` from canada.ca (2026-12-10): indexation page 2027 column, T4127 124th ed. (Jan 2027) Tables 8.1–8.2, RRSP $35,390 / TFSA $7,500. Additional CESG 2027 bands derived per the ESDC user guide footnote (first two federal thresholds) — ESDC's own 2027 table not yet published. `test/rules-data-2027.test.ts` worked example matches to the cent
- [x] Release checklist (doc 07) audited 2026-12-10 — all 11 gates pass. README now lists every unmitigated threat from doc 06 §6; the `src/rules/data/` exemption is written into doc 06 and CLAUDE.md
- [x] 3.3 `upsert_account_facts`, closed fact registry (`src/facts/keys.ts`), RESP beneficiaries; migration 2
- [x] 3.4 RESP engine (`src/rules/resp.ts`), `get_resp_status` — **exit check done 2026-12-10**: 8 hand-worked scenarios against CRA/ESDC rules and the real 2026 data match to the cent (`test/resp-cra-check.test.ts`). Finding fixed the same day (migration 4): `additional_cesg_received_to_date_cents` is stored, carry-forward counts basic CESG only, Additional CESG is capped by the shared $7,200 lifetime limit — per the ESDC RESP provider user guide §1.1.1, §5.4, §5.5.3. Note: CRA, ESDC and RC4092 pages disagree on the middle Additional CESG band (58,523 vs 59,523; 117,045 vs 114,750); the data file uses ESDC's, which match the 2026 federal bracket thresholds
- [x] 3.5 RRSP/TFSA/FHSA room (`src/rules/registered.ts`), `get_registered_room`
- [x] 3.6 Mortgage engine (`src/mortgage/engine.ts`), `get_mortgage_summary`, `project_mortgage`, `get_bills` — **exit check: match a real lender schedule to the cent (user)**
- [x] 3.7 `estimate_tax` (`src/rules/tax.ts`), `list_potential_deductions`, `get_net_worth` — synthetic brackets until 3.2
- Tool count: 24 (the v1 number in doc 02).

### Phase 4 — Other banks ✅ (code complete 2026-12-10; 325 tests)
- [x] 4.1 PDF text layer → lines/cells (`src/ingest/pdf/layout.ts`, pdfjs-dist 6.5.438 pinned); `ingest_statement` is now async
- [x] 4.2 TD credit card PDF (`td-credit-card-pdf`) — PROVISIONAL; reconciles; year-end dating
- [x] 4.3 RBC + Scotiabank CSV (chequing + card) — PROVISIONAL
- [x] 4.4 Generic OFX/QFX (1.x SGML + 2.x XML, all kinds, last-4 mask only)
- [x] 4.5 BMO + CIBC CSV (chequing + card) — PROVISIONAL
- [x] Tangerine chequing CSV (post-v1 in doc 04, built 2026-12-10) on the mapped-CSV reader — PROVISIONAL; a savings export is read as chequing (the file names no account type)
- Migration 3: `ingest_batches.balance_reconciles` nullable (not checkable ≠ failed)

### Phase 5 — Release polish ✅ (code complete 2026-12-10; 330 tests)
- [x] 5.1 `test/no-network.test.ts` (static scan + runtime socket/fetch/dns trap over every tool and CSV/OFX/PDF ingest) and `test/no-hardcoded-figures.test.ts` (TS scanner, template-aware, self-tested); CI gate. Written fresh here — the older `claude/reverent-faraday-8838c7` branch is superseded
- [x] 5.2 README (install, data folder, Claude Desktop, tools, correctness, honest privacy section) — screenshots still to add
- [x] 5.3 CONTRIBUTING.md + `docs/parser-guide.md`
- [x] 5.4 package 0.1.0 (no longer private), `prepublishOnly` runs check + build, provenance, CHANGELOG.md — **publish needs the user's OK**
- [x] 5.6 `test/e2e/stdio.test.ts` (`npm run test:e2e`, also in CI after build): the built `dist/index.js` as a real stdio process — ingest, spending summary, `estimate_tax` for 2026 and 2027 (and `missing` for 2030), database persisted across a restart, re-ingest is `already_ingested`. Not a substitute for the Claude Desktop check
- [x] 5.7 Scale check (60,000 synthetic rows, 5 years): every tool under 1 s except ingest (6 s, one-off). `find_anomalies` was 124 s (three quadratic passes) → 0.36 s, output identical to the old version across 24 range/sensitivity/transfer combinations; `test/scale.test.ts` guards it
- [x] 5.8 Parser robustness (`test/parsers/robustness.test.ts`): all 11 parsers × 60 seeded mutants of each text fixture, 120 mutated PDF text layers, degenerate inputs. Contract: a well-formed result (integer cents, real dates, last-4 mask) or a plain `Error`. Found one bug: the four mapped-CSV parsers leaked csv-parse's `CsvError` on an unclosed quote — fixed
- [x] 5.9 Tool-input probe (`test/tool-inputs.test.ts`): every tool × boundary/adversarial values built from its own input schema (>200 calls); fails on any internal error. Found: huge cents overflowed in `estimate_tax`, date facts accepted impossible dates — fixed with `MAX_INPUT_CENTS` (`src/money.ts`, shared `centsInput` schema) and `isIsoDate` for date facts
- [x] 5.10 Parallel ingest: the PDF read is the only await in the server; a second duplicate check after it makes parallel calls with the same PDF answer `already_ingested` (was `period_overlap`; never double-counted). Tests in `test/parsers/td-credit-card-pdf.test.ts`
- [x] 5.11 Database safety (`src/store/db.ts`): a schema newer than the build is refused at startup (`NewerSchemaError`, DB untouched); an existing DB is copied to `<db>.pre-v<N>.bak` with `VACUUM INTO` before migrating. `ingest_statement` on a folder: "not a file"
- [x] 5.12 Response size at 60,000 rows: every tool under 25 KB except `query_transactions` (~350 B/row, so its 1,000-row cap is ~350 KB; the model picks the limit). Tool results are now compact JSON (−26%, same content)
- [x] 5.13 File size cap `MAX_STATEMENT_BYTES` (50 MiB, `src/ingest/types.ts`): ingest refuses before reading; `list_pending_statements` marks `too_large` without reading or hashing. Doc 02 updated
- [x] 5.14 Ingest profiled at 60,000 rows: half the time was re-preparing the row INSERT. `cachedStatement` (`src/store/db.ts`) prepares it once per database: 5.9 s → 2.8 s
- [x] 5.15 `test/docs-drift.test.ts`: doc 02 has a section per registered tool naming every input parameter, and the README table lists exactly the registered tools. Fixed 10 undocumented parameters and a wrong Conventions claim (`list_potential_deductions` has no `include_transfers`)
- [x] 5.16 CLI (`src/cli.ts`, node:util parseArgs, strict): `--help`, `--version`; unknown options exit 2 instead of silently using the current directory. SECURITY.md (private reporting; never attach real data), shipped in the package
- [x] 5.17 `ConfigError` (`src/config.ts`): a bad settings.json names the file and each problem, no stack trace (same for a newer-schema database); `province` is one of the 13 codes
- [x] 5.18 Month-end balances (`src/ingest/month-ends.ts`, migration 5): for a reconciled batch, each month end inside the period = closing − amounts dated after it; source `statement_month_end`, removed with its batch. Checked against the TD fixture's own running balance
- [x] 5.19 Privacy sweep (`test/redaction-sweep.test.ts`): all 24 tools with default arguments over data where recurring, anomalies and rule previews all hold pharmacy rows — no health merchant anywhere; with `redact_merchants`, no merchant at all. Found: `get_uncategorized` ignored `redact_merchants` — fixed
- [x] 5.20 Account-number backstop (`src/ingest/mask.ts`): the pipeline masks 7+ digit runs (spaces allowed) in descriptions, failed rows and warnings for every parser. Found leaks: OFX failed rows kept `<BANKACCTTO><ACCTID>`; TD rows kept space-separated card numbers
- [x] 5.21 Idempotency sweep (`test/idempotency.test.ts`): each write tool called twice leaves every table unchanged. Found: a beneficiary given by label + birth year failed on repeat — now updates it
- [x] 5.22 Order-independence sweep (`test/order-independence.test.ts`): 12 statements from 6 banks in 4 orders store identical results. Found: transfer pairing was incremental and order-dependent — now undone and recomputed over all rows each run (60k-row ingest 2.8 → 3.1 s). Tie-breaks (same bank, nearest date) were tried and dropped as guesses
- [x] 5.23 Replace sweep (same file): a statement replaced via `replace_batch_id` leaves the database identical to one that only ever saw the corrected file — passed first time
- [x] 5.24 Overlapping-export sweep (`test/overlapping-exports.test.ts`): 4 months of TD history as one file vs overlapping slices in 4 orders, with identical same-day purchases on the overlap days — same transactions, recurring, spending, cash flow; month-end balances agree. A non-matching overlap is refused. Passed first time
- [x] 5.25 Cross-tool consistency (`test/cross-tool-consistency.test.ts`): 12 accounts across 6 banks plus a pharmacy account; for each account and both transfer settings, spending (all 5 group_by, in/out/both) = cash flow, rows sum to the net, month/quarter/year agree. Passed first time
- [x] 5.26 coverage_warning sweep (`test/coverage-warning-sweep.test.ts`, rule 10): every tool is listed as checked or exempt with a reason. Found 5 dependent tools without the warning — get_bills, get_net_worth, get_balance_history, get_registered_room, get_resp_status (room could read too high on a missed contribution) — now added
- [x] 5.27 Order sweep extended to every read tool's output (23 calls plus per-account history and per-batch reports) and `test/tie-order.test.ts` (all-ties data). Found: get_uncategorized ordered ties by ingest order — fixed; explicit final tie-breaks added to spending summary, bills and findOverlappingBatches
- [x] 5.28 Calendar-edge review. Date helpers are integer day numbers with month-end clamping (fine). Found: RRSP "60 days" window was wrong when day 60 is a weekend — CRA's published 2025-year deadline is March 2, 2026. Replaced by `prior_year_contribution_deadline` dates from canada.ca (important-dates page; contributions page for March 1, 2027); schema checks the date falls in its year. **3.2 spot-check: please include these two dates**
- [x] 5.29 `test/calendar-edges.test.ts`: Dec 2027–Mar 2028 export — month ends on Dec 31/Jan 31/Feb 29, Q4/Q1 and year splits, no coverage gap across the year, a charge on the 31st/29th detected as monthly. Passed first time
- [x] 5.30 Path-safety review: links (junction, file symlink) out of statements/ are refused and not listed (already so; now tested). Fixed: existence probe via "not found" vs "outside", and false rejection of `..name` files
- [x] 5.31 Hostile-file bounds (`src/ingest/bounds.ts`, `test/bounds.test.ts`): 200k junk rows stored 19 MB of failed-row text → 9 KB (first 100 kept, count exact); 40 KB descriptions → 200 chars (ingest 7.6 s → 1.2 s); warnings capped at 100
- [x] 5.32 ReDoS: user `description_regex` patterns run on V8's linear engine (`src/categorize/safe-regex.ts`, experimental flag set at startup; case folded by hand since the engine has no `i`). Defaults fall back to backtracking only if a future Node lacks the engine; user regex rules are then refused. **Watch: CI on Node 24 must keep `LINEAR_REGEX_AVAILABLE` true**
- [x] 5.33 Input bounds (`test/input-bounds.test.ts`): SQL is fully parameterized and `merchant_contains` uses INSTR (no wildcard injection). Found: unbounded id lists hit SQLite's variable limit (internal error) and a 1 MB category name was stored for good — shared `idInput`/`idListInput`/`categoryNameInput`/`textInput` limits now on every tool
- [x] 5.34 Multi-process safety (`test/e2e/concurrent.test.ts`: 4 processes on a fresh DB, on an older DB, and 2 with overlapping exports). Found: same-file ingest from two processes failed with UNIQUE constraint (the in-process recheck cannot see another process). Fixed: ingest tail in one BEGIN IMMEDIATE transaction; all write transactions immediate (a deferred read-then-write gets SQLITE_BUSY at once under WAL); migrations re-read the version under the lock; backup race tolerated
- [x] 5.35 Perf regression from 5.32 caught by the 60k-row run: default rules on the linear engine made recategorize 0.6 → 2.0 s, ingest 3.1 → 4.7 s. Defaults (our fixed patterns) back on the backtracking engine; user patterns stay linear. Back to 0.62 s / 3.1 s
- [x] 5.36 stderr audit (`src/log.ts`, `test/log-safety.test.ts`): `console.error(err)` printed error properties and causes — a csv-parse error carries the raw row, card number included. All diagnostics now via logError (name, masked message, frames); rule-skip logs omit the pattern; ESLint `no-console` in src/ except entry points; normal operation is silent on stderr
- [x] 5.37 Redaction sweep gap: get_ingest_report, get_mortgage_summary, project_mortgage and get_registered_room were "swept" with arguments that made them error, so they were never checked. Sweep now fails on any errored call. Found: a failed pharmacy line came back raw from get_ingest_report — failed lines are now categorized at read time (line and each field) and withheld when sensitive or with redact_merchants
- [x] 5.38 Error-text audit: csv-parse "Invalid Opening Quote … value is \"<field>\"" reached the model via IngestError and failed-row reasons. `csvErrorReason()` withholds quoted text (both CSV families). Other thrown messages carry only counts, last-4 masks, ids or file names
- [x] 5.39 CHANGELOG rewritten as one 0.1.0 entry (it had a duplicated [Unreleased] block from a `$'` replacement token; README status was stale too)
- [x] 5.40 Stateful fuzz (`test/stateful-fuzz.test.ts`): 10 seeds × 40 random steps (ingests incl. malformed and overlapping slices, replacements, rules incl. Pharmacy and a pathological regex, recategorize, facts); after every step: no stderr, spending = cash flow = rows, no health merchant in 7 read tools, no natural key twice. Passed first time
- [x] 5.41 Package: build now clears dist/ (a deleted module would otherwise ship stale) and emits no source maps (they pointed at unshipped .ts files): 144 → 76 files, 139 → 95 KB
- [x] 5.42 CI (windows, Node 22) failed the multi-process e2e: "database is locked" from `PRAGMA journal_mode = WAL` while several processes opened a new file — SQLite answered BUSY without waiting. openDatabase now reads the mode first and retries the read/switch on SQLITE_BUSY for up to 5 s; the test uses 8 processes. Not reproducible on this machine (a plain exclusive lock is waited out correctly); confirmed: CI run 48727229672 (2026-12-11) passed on all four jobs. Node 24 jobs passed, so the linear regex engine is available there
- [x] 5.43 Health coverage: Dental, Vision and Practitioners had no default rules at all (merchant shown); pharmacy only 6 chains. Added EN/FR keyword rules for all four and Quebec pharmacy / optical chains; changed default rules now re-derive stored categories at startup (`test/health-rules.test.ts`)
- [x] 5.44 CSV encodings: Windows-1252 files (Excel, French exports) were decoded as UTF-8, so É became U+FFFD — garbled merchants, different natural keys from a UTF-8 copy, and CLINIQUE MÉDICALE missed its health rule (shown unredacted). `decodeText()` reads valid UTF-8 as UTF-8, else 1252 (`test/encoding.test.ts`). Parser versions not bumped: nothing released yet
- [x] 5.45 Read-tool timings at 60k rows: every read tool ≤ 0.1 s except find_anomalies 0.36 s; set_category_rule (apply) ~1.1 s, recategorize dry run 0.63 s; restart 11 ms, restart after a default-rule change ~1 s. Found that the 5.43 startup re-derivation skipped transfer pairing and the recurring refresh, so a monthly pharmacy charge stored before its rule kept category null in recurring_charges and get_recurring_charges showed "Rexall". Startup now runs the same three steps as an applied recategorize; tested as equivalent
- [x] 5.46 French wording: no keyword default had a French form, so in a Quebec export PAIEMENT VISA counted as spending (double with the card purchases) and VIREMENT ENTRE COMPTES too. All 10 keyword rules gained French forms (Interac e-transfers deliberately excluded); cleanDescription folds accents so CAFÉ DÉPÔT = CAFE DEPOT (`test/french.test.ts`). The French forms are from general knowledge, not real exports: confirm with real Quebec lines
- [x] 5.47 Accent folding carried through: merchant_exact / merchant_contains rules and the query_transactions merchant filter compare with `foldText()`, so "Café Dépôt" or "café" match the stored "Cafe Depot". Folding is once per row (recategorize 60k: 0.63 → 0.45 s)
- [x] 5.48 Time zones: every "today" was the UTC date of the clock, so from 4–7 pm local (by zone) it was tomorrow, and on Dec 31 next year (tax year, registered room year, last closed month, net worth as_of, mortgage today, facts as_of). `localDate()` reads the local calendar; vitest pins TZ=UTC; `test/timezone.test.ts` runs Vancouver/Toronto/St. John's
- [x] 5.49 Payee coverage probe (77 common Canadian payees: 58 already categorized). Added utilities in every province (Hydro Quebec unhyphenated, Manitoba Hydro, SaskPower, NS/NB Power, ATCO, Énergir, ...), Super C, The Beer Store, Couche-Tard/Circle K (merchant only), and an Income Tax category (Financial) with a CRA / Revenu Québec / instalment keyword. Insurers left uncategorized on purpose (home vs auto); `test/merchant-coverage.test.ts`
- [x] 5.50 Cross-account double counting: a TD CSV (td-chequing) and the same account's OFX (td-chequing-0000) were both stored — November outflow doubled. `src/ingest/cross-account.ts` refuses a file whose new rows mostly match another account (same sign + amount, date ±3 days; ≥3 rows and ≥50%) as `matches_other_account`; `allow_matching_account` overrides. period_overlap message now warns that replace_batch_id is wrong for a different account. Synthetic bank fixtures repeat each other's rows, so the multi-bank invariant tests opt in (`test/cross-account.test.ts`)
- [x] 5.51 Balance continuity between batches: Nov export closing 900.00 and Dec export opening 875.00 passed every check (each file reconciles, both months covered). `src/analysis/balance-breaks.ts` compares consecutive non-overlapping batches; reported by get_coverage_gaps (`balance_breaks`), coverage_warning (code `balance_breaks`, scoped to the days strictly between) and an ingest `balance_break` warning. The overlapping-exports invariant caught a first-draft false positive (an export inside another, compared across it) (`test/balance-breaks.test.ts`)
- [x] 5.52 Currency: a USD OFX (CURDEF USD) was stored as a CAD account and its amounts summed into CAD totals. Now refused with the reason; RBC USD$-only rows fail with the reason and an all-USD$ RBC export is refused (`test/currency.test.ts`). Checked first: card balance sign is the same in TD Visa CSV and PDF (owed negative), and OFX LEDGERBAL is read signed per the OFX convention — a bank that breaks it would show as a balance_break warning, not a wrong total
- [x] 5.53 Amount formats: parseCents is strict (nothing was misread), but French amounts ("12,34", "1 234,56" with no-break spaces, "12,34 $") failed every row of a French CSV export. `parseStatementAmount()` reads them where unambiguous and leaves the rest to parseCents; both CSV families use it (`test/amount-formats.test.ts`). OFX already accepted a comma decimal
- [x] 5.54 Date order: the slash-date parsers assumed month/day per row, so a day/month (French) export had every date with day ≤ 12 silently swapped and the rest refused. `slashDateOrder()` decides per file (numbers > 12, else which reading keeps rows in date order, else month/day with `date_order_assumed`); a file mixing both is refused. TD and mapped CSV families; sniffing accepts either order (`test/date-order.test.ts`)
- [x] 5.55 ingest_statement description brought up to date: period_overlap (replace only for the same account, a new account_id for a different one), matches_other_account (override only on the user's confirmation), and the balance_break / date-order warnings
- [x] 5.56 Timed the new checks at 60k rows: cross-account refusal of a 60k copy 0.73 s, allowed copy 3.5 s, restart after a rule change with 120k rows 1.4 s; nothing to fix. UTF-16 files with a byte-order mark (Excel "Unicode" save) are decoded as UTF-16: their bytes were valid UTF-8 with a NUL after every letter, so they decoded to garbage instead of failing
- [x] 5.57 Separators: French-locale Excel saves "CSV" with semicolons (comma = decimal separator), "Unicode text" with tabs; both families assumed commas, so every row failed. `detectDelimiter()` picks comma / semicolon / tab from a sample (consistent field count, most fields, tie → comma) (`test/csv-delimiter.test.ts`). Ingest at 60k unchanged (3.1 s)
- [x] 5.58 A file whose every row failed was stored as an empty "ok" batch, recording its hash: the same file answered already_ingested even after an upgrade that could read it. Now refused with the count and reasons (quoted text withheld), nothing stored (`test/unreadable-file.test.ts`)
- [x] 5.59 Exports re-saved in Excel: it rewrites slash dates as ISO or "03-Nov-26" (locale-dependent) and leaves ",,,," rows; ISO and named-month TD files were refused outright and an ISO RBC file was not detected. `parseExportDate()` reads ISO, English/French named months and slash dates in both CSV families; all-empty rows are skipped (`test/excel-resaved.test.ts`). The Scotiabank malformed fixture's "wrong date format" row used ISO, now valid; it uses "11.21.2026"
- [x] 5.60 Amounts as Excel and typeset exports write them: "$60.00", "-$60.00", "($60.00)", "60.00-" already read; added the minus sign U+2212 and a leading "+". Scientific notation ("1.94E+03", Excel's display of a wide number) stays refused: it can drop cents
- [x] 5.61 Re-saved copies checked: a TD export re-saved with ISO dates or semicolons dedups against the original (0 inserted, period_overlap_deduplicated). OFX decoded by its header: UTF-8 under ENCODING:USASCII/CHARSET:1252 stored CLINIQUE MÃ\u0089DICALE (garbled, health keyword missed). Now `decodeText()`. And Node 22's windows-1252 TextDecoder is Latin-1 for 0x80–0x9F (’ € – became controls; newer Node differs), so `decodeText` maps that range itself — affects every CSV too (`test/encoding.test.ts`)
- [x] 5.62 Unicode forms: an export with "É" as E + combining accent (NFD) next to a stored NFC copy got different natural keys; the overlap guard stopped it but reported the rows as not matching, steering toward replace or a new account. Descriptions are now NFC when stored and in normalize() (`test/unicode-forms.test.ts`; doc 03)
- [x] 5.63 More export date forms: two-digit years ("11/3/26"), dashes ("11-03-2026", order detected like slashes), year first ("2026/11/3", "2026-11-3"), long dates ("Nov 3, 2026", "November 3, 2026", "3 novembre 2026"). Mixed separators, dotted dates and impossible dates stay refused (`test/excel-resaved.test.ts`, `test/dates.test.ts`)
- [x] 5.64 Re-save invariant (`test/resave-invariant.test.ts`): every CSV fixture × 10 transforms (CRLF, BOM, NFD, 1252, UTF-16, semicolons, tabs, ISO dates, dropped trailing zeros, blank rows) and 4 real-save combinations must add nothing — 294 cases. Found: blank rows made detection fail (needs_bank) for CIBC, BMO, Scotiabank card and a TD card file — detectors now skip all-empty rows like the parsers; a TD card export with ISO dates tied with the CIBC card layout — CIBC's card-number column now refuses a money amount OFX/QFX fixtures added with byte-level transforms (CRLF, BOM, NFD, 1252 and combinations): 12 cases, all pass with no change
- [x] 5.65 Control and invisible characters in statement text were stored and shown as-is: NUL, escape codes and bidi overrides reached the model; "PHAR<ZWSP>MAPRIX" missed its health rule and was shown unredacted; a card number split by zero-width spaces or soft hyphens escaped the rule-8 mask. `cleanText()` (NFC, drop \p{Cf}, \p{Cc} → space) runs before masking on every parser's output (`test/control-characters.test.ts`)
- [x] 5.66 Rule-8 mask gaps: card numbers written with dashes ("4500-1234-5678-9012"), dots or double spaces, dashed Amex numbers and transit-account numbers were stored in full or with 9 digits showing. Numbers of 12+ digits in groups of 3+ joined by dashes, dots or several spaces now keep only their last 4; dates, phone numbers and amounts are untouched (`test/mask.test.ts`)
- [x] 5.67 Tool arguments: a reversed range returned empty results from query_transactions, get_cash_flow and get_coverage_gaps (find_anomalies refused it), and an unknown account id returned empty rows: both read as "no spending"; so did a misspelled or wrongly-cased category ("grocery"). register.ts checkCommonArgs refuses both for every read tool before its handler runs, naming the stored ids (`test/common-args.test.ts`; doc 02 Conventions)
- [x] 5.68 Unknown argument names were silently dropped by the SDK's non-strict schemas: get_uncategorized given from/to answered unfiltered, which the model would read as filtered. Input schemas are now strict (`z.object(shape).strict()`), refused with "unrecognized key", and the listed schemas carry additionalProperties: false
- [x] 5.69 A range no statement covers got the general missing_months warning ("totals cover less than the full range"), which understates a $0 that means unknown. New leading code `no_coverage` when no batch of the filtered accounts overlaps the range (`test/no-coverage.test.ts`; doc 02)
- [x] 5.70 merchant_contains never matches a redacted row (by design), but said nothing, so 0 matches for "rexall" read as "no Rexall purchases". query_transactions now returns `rows_not_searched: { count, reason }`, counted over the other filters only so it cannot probe by text (`test/rows-not-searched.test.ts`; doc 02)
- [x] 5.71 find_anomalies was the one list tool with no cap: its size grew with the data (13 KB over 5 synthetic years; more on real data at high sensitivity). Now `limit` (default 100, max 500), newest first, with total_flagged / returned / truncated (`test/anomaly-limit.test.ts`; doc 02)
- [x] 5.72 get_spending_summary group_by merchant returned every merchant: 269 KB for 3,000. Now `limit` (default 200, max 2000) keeps the largest groups (month groupings in month order) and sums the rest in `other`; rows_total / truncated; grand total unchanged (`test/summary-limit.test.ts`; doc 02). Other groupings measured small (month 3 KB, month_category 4 KB, uncategorized 10 KB)
- [x] 5.73 coverage_warning (on most responses) listed every missing month: ~4.4 KB per account over a 37-year range, per response. Consecutive months are now "YYYY-MM..YYYY-MM" runs (`monthRuns`); get_coverage_gaps keeps the full list (`test/no-coverage.test.ts`; doc 02)
- [x] 5.74 Package e2e (`test/e2e/package.test.ts`): `npm pack`, unpack to a temp folder, start dist/index.js from there over stdio (dependencies borrowed by junction, so offline): checks the file list (dist, rules data, package.json; no src/test/fixtures/data) and that a rules-backed tool answers with the package version. Passed first time; it guards the "files" list from now on
- [x] 5.75 A damaged database file (not a database, truncated) crashed startup with a raw SQLite stack trace; Claude Desktop shows only "server disconnected". `DamagedDatabaseError` (SQLITE_NOTADB / SQLITE_CORRUPT on open): a plain message, file untouched, how to start again or restore a .bak. An empty file still becomes a new database (`test/damaged-database.test.ts`; README)
- [x] 5.76 Other storage failures: a data path that cannot be opened (parent is a file, path is a folder, no permission) crashed startup with a stack trace → `StorageError` naming --home; during tool calls, SQLITE_READONLY / FULL / CORRUPT / IOERR surfaced as SQLite's terse text → `storageErrorMessage()` says what happened and that the change was not stored (every write is in a transaction). A read-only database still serves reads (`test/damaged-database.test.ts`)
- [x] 5.77 list_pending_statements read and hashed every file in the inbox, of any type, with no cap on files walked or listed. Now: only statement types read (others counted), sorted, at most `limit` listed (pending_total / truncated), walk stops at 5 levels and 10,000 files. Junction out of the statements folder confirmed refused by ingest and not followed by the walk (`test/inbox-walk.test.ts`; doc 02)
- [x] 5.78 Unreadable PDFs: a scan without bank/format answered needs_bank ("supported formats are listed in doc 04 §3", which the model cannot read), and with them a parser error; a password-protected PDF answered pdfjs's "No password given". The pipeline now refuses both before any parser, saying what the file is and what to download instead; needs_bank with no candidate lists the supported banks and formats inline (`test/pdf-unreadable.test.ts`) An OFX investment statement (INVSTMTRS) is named as one, pointing at upsert_account_facts for balances (several accounts in one OFX file were already refused clearly)
- [x] 5.79 Money fact signs: every int_cents fact accepted a negative, so a typo'd negative payment, principal, income or lifetime contribution reached the mortgage and grant arithmetic. Only cra_reported_room_cents (CRA shows an excess after an over-contribution; description now says to enter it as shown) and balance_cents are signed; the rest are refused below zero. A refused upsert_account_facts also left behind the account it had just created; it is now removed (`test/fact-signs.test.ts`)
- [x] 5.80 Future dates in facts: an as_of_date after today replaced the current figure (one value per key), reported staleness_days -173, made this year's room "requires input" and left a future balance silently out of net worth. Refused now, as are a beneficiary birth_year after this year (negative age in grant math; schema allowed up to 2999) and an opened_date after today (`test/fact-signs.test.ts`)
- [x] 5.81 A statement row dated after today (e.g. a day/month swap) was stored silently and stretched the batch period to that date, so coverage claimed months that had not happened. Ingest now refuses the file (count, first date, line; nothing stored), with one day of slack for a bank a time zone ahead. Three tests whose synthetic rows run to late December 2026 now use a 2027-01-15 clock (`test/future-rows.test.ts`; doc 02)
- [x] 5.82 A batch stored with some unreadable rows (e.g. an Excel 1.5E+03 amount) reconciles over the rows it kept, so no coverage_warning flagged it and totals over its period silently lacked those rows. New code `failed_rows` with `failed_rows: [{batch_id, account_id, rows_failed}]`. Also checked: merchant_contains uses INSTR (no LIKE wildcards), rule regexes run on the linear engine, two-digit years map to 20xx (a misread 99 is now refused as future), huge amounts fail as rows, long descriptions cut to 200 (`test/failed-rows-warning.test.ts`; doc 02)
- [x] 5.83 project_mortgage edges: a lump sum dated before the projection start was applied (claimed 16 months saved) → refused; one dated after payoff was silently ignored (zero savings read as a real answer) → `lump_sum_applied_cents` (0, or capped at the balance); under negative amortization the known term-end balance/interest came back null and total_interest_cents was the interest up to where it stopped → term-end figures kept, total and interest saved null; schedule "full" weekly over 30 years was 412 KB → 520 rows per projection with schedule_rows_total / schedule_truncated (`test/mortgage-scenarios.test.ts`; doc 02)
- [x] 5.84 estimate_tax: province "zz" answered "requires rules data: ZZ tax data" as if a table could exist → refused with the 13 codes; an RRSP deduction above income was capped silently → rrsp_deduction_applied_cents / rrsp_deduction_unused_cents (`test/tax-inputs.test.ts`; doc 02)
- [x] 5.85 RESP: additional_cesg_received_to_date_cents above the cesg_received_to_date_cents total it is part of was accepted and inflated carry-forward grant room ($4,000 from a $100 total). Now refused, checked on the stored row so a figure from an earlier call counts, and the call rolls back. Over-contribution (negative lifetime room) and an aged-out beneficiary already reported plain numbers (`test/fact-signs.test.ts`)
- [x] 5.86 Empty answers over no data: get_net_worth with no account (or only stale balances) returned total $0.00 with coverage_warning null, and get_recurring_charges with no transactions an empty list with null (explicitly). Both now carry no_coverage. Also swept: every tool given an unknown id or an empty database answers clearly (`test/empty-answers.test.ts`; doc 02)
- [x] 5.87 query_transactions had no paging: rows past `limit` (max 1000) were reachable only by narrowing the range. Keyset `cursor` / `next_cursor` (sort key of the last row, base64url JSON; refused if malformed or from the other order_by); `truncated` now means more rows follow this page. A statement ingested between pages neither repeats nor skips rows (`test/transaction-paging.test.ts`; doc 02)
- [x] 5.88 A write that waited past the 5 s busy timeout (another MCP client or a backup tool holding the database) surfaced "database is locked"; SQLITE_BUSY*/LOCKED now say what happened, that nothing partial was stored, and to call again. Also measured over 25 years of monthly rows: get_cash_flow 62 KB by month (21 KB by quarter), get_balance_history 33 KB, recurring 1 KB: no cap needed (`test/damaged-database.test.ts`)
- [x] 5.89 Category rules could be added but never removed or listed: a mistaken rule (`.` under Transfers drops every row from spending) was permanent. New tool `remove_category_rule` (user rules only; re-categorizes by default, with preview). `list_categories` gains `user_rules`, the pattern hidden for sensitive categories (and under redact_merchants) unless include_sensitive_detail; the redaction sweep now seeds a rule naming the secret pharmacy (`test/remove-rule.test.ts`; doc 02, README)
- [x] 5.90 set_category_rule with create_category made "groceries", "Groceries " and "GROCERIES" as categories beside Groceries, splitting spending across them. Case/spacing duplicates are refused; a similar name (Grocery) is created with `similar_existing_categories`. The did-you-mean matcher moved to shared `similarNames()` (`test/category-names.test.ts`; doc 02)
- [x] 5.91 Rule 8 for typed text: a full account/card number in an account nickname, a string fact (lender), a beneficiary label or a category rule pattern was stored as typed (statement text was masked, these were not). All now masked to the last 4 with maskLongNumbers; a masked rule pattern ("TFR-TO 123456789012" → "TFR-TO …9012") now matches the masked description, which the full number never could. An account_id with 7+ digits is refused by upsert_account_facts and ingest_statement (`test/free-text-numbers.test.ts`; doc 06) Also the stored batch `source_path`: a file named "TD_Chequing_1234567890123.csv" was stored and returned by get_ingest_report with the full number; now "…0123" (display only; dedup is by content hash)
- [x] 5.92 Migration 6 (data only, new optional `run` hook on Migration): masks full numbers already stored in nicknames, string facts, beneficiary labels, user rule patterns and batch source_path by a version before 5.91. Its .pre-v5.bak keeps the old text (doc 03/06 say to delete it once checked) (`test/migration-mask.test.ts`) A masked rule also gets the rule_id set_category_rule would now give it (`userRuleId()`, now shared), transactions' category_source/transfer_source follow it, and a twin stored after the fix is merged rather than left as a duplicate
- [x] 5.93 A stated period (OFX DTEND, PDF statement period) ending after today was stored as-is, so coverage claimed future months (DTEND 2027-03-31 → no gaps through March). Now stored as ending at today (or its last row) with warning `period_end_after_today`; a period starting after today is refused. Comma-decimal TRNAMT checked: already parsed right (`test/future-rows.test.ts`)
- [x] 5.5 LICENSE (MIT), issue forms (bug, statement format — both warn against real data), PR template, CI on push/PR (Ubuntu + Windows × Node 22/24, check, build, private-data scan, audit)

## Waiting on the user

| Needed for | What |
|---|---|
| 1.5 | 2–3 lines of a TD chequing CSV export, amounts and merchant names changed |
| 1 exit | Connect the server to Claude Desktop and ask "what did I spend in November?" |
| 2.1 | Same as 1.5 for a TD Visa CSV export |
| 3.2 | Spot-check `src/rules/data/2026.json` and `2027.json` against their sources (both done by fetch, 2026-12-10). Recheck 2027's Additional CESG bands when ESDC publishes its 2027 table |
| 3.6 | A page of your lender's amortization schedule (balance, rate, payment) |
| 4.2–4.5 | 2–3 altered lines of each bank export you use (RBC/Scotia/BMO/CIBC/Tangerine CSV, a TD Visa PDF page's transaction lines) |
| 5.2 | README screenshots (Claude Desktop with synthetic data) |
| 5.4 | OK to `npm publish` (after 3.2 and parser confirmations) |

## Decisions made during the build

- 2026-12-10 (3.2): `.gitignore` `data/` and the pre-commit hook also matched `src/rules/data/`, so rules data (and its README) could never be committed. Exception added for exactly that folder (`*.json` + README); every other `data/` stays blocked (verified).

- 2026-12-10 (Phase 5): flagged literals fixed rather than opted out where a helper was cleaner (`SNIFF_BYTES`, `roundRatio`, `yearOf` moved out of src/rules); opt-outs remain for zod bounds (years, page cap).

- 2026-12-10 (Phase 4): OFX and balance-less CSVs store `balance_reconciles = NULL` with a `reconciliation_not_possible` warning instead of a failed check, so they don't raise `coverage_warning` on every aggregate.
- 2026-12-10: pdfjs-dist 6.x (not 5.x): 5.6.83–6.2.107 has a code-execution advisory on opening a PDF. Node floor raised 20 → 22.13 (Node 20 is end-of-life since 2026-04).
- 2026-12-10: Multi-account OFX/CSV files are refused with a reason rather than split.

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
