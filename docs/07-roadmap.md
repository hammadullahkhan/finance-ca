# 07 — Roadmap & Launch Plan

Effort estimates assume an experienced TypeScript developer working evenings.
They are build-time only and exclude the time spent finding real statement
samples, which is often the actual bottleneck.

---

## Phase 0 — Specification ✅
**Status: complete.** This doc set.

---

## Phase 1 — Walking skeleton
**Goal:** one real TD statement in, a correct answer out, end to end.
**Effort: ~17h**

| # | Task | Est. |
|---|---|---|
| 1.0 | `git init`; confirm `.gitignore`; pre-commit hook blocking private-data patterns (doc 06 §4.1), tested by trying to commit a dummy `statements/x.csv` | 1h |
| 1.1 | Scaffold: `package.json`, `tsconfig`, `vitest`, strict mode, lint | 1h |
| 1.2 | `money.ts` — cents helpers, parsing, formatting, `roundCents()` (doc 01 §5.1) + full unit tests | 1h |
| 1.3 | SQLite schema from doc 03, migration runner, repository layer | 3h |
| 1.4 | MCP server boots over stdio, registers one trivial tool, connects to a client | 2h |
| 1.5 | **TD chequing CSV parser** + 3 redacted fixtures + reconciliation and per-row running-balance tests | 4h |
| 1.6 | `ingest_statement` with content-hash idempotency and both overlap rules (doc 02): `replace_batch_id` for statements, natural-key dedup for exports | 2h |
| 1.7 | `query_transactions`, `get_spending_summary`, `list_accounts` | 3h |

**Exit criteria**
- One real statement ingested, `balance_reconciles: true`
- The assistant correctly answers *"what did I spend in November?"*
- `.gitignore` and pre-commit hook in place **before** any real file is parsed
  (task 1.0 is done first)
- Re-ingesting the same file inserts zero rows
- Ingesting a second export whose date range overlaps the first inserts only
  the new dates

In Phase 1 only chequing is ingested, so the credit card payment line counts as
an outflow from chequing. That is correct until the card is ingested in
Phase 2, when transfer detection (2.4) takes it out of spending.

> This is the phase that proves the idea. Everything after it is addition, not
> risk.

---

## Phase 2 — Make it actually useful
**Goal:** the thing you'd use weekly.
**Effort: ~20h**

| # | Task | Est. |
|---|---|---|
| 2.1 | **TD credit card CSV parser** + 3 redacted fixtures (card balances normalized negative) | 3h |
| 2.2 | Merchant normalization pipeline + Canadian alias table | 3h |
| 2.3 | Categorization engine, default rules, `set_category_rule`, `recategorize`; sensitive-category redaction | 4h |
| 2.4 | Transfer detection — pairing across accounts, transfer categories, aggregates exclude transfers (doc 03 "Transfers") | 3h |
| 2.5 | `get_recurring_charges` — clustering, cadence detection, `appears_active` | 4h |
| 2.6 | `get_cash_flow`, `get_coverage_gaps`, `find_anomalies` | 3h |

**Exit criteria:** the assistant can list your subscriptions, flag the one that
went up, and show 12 months of spending by category without you pasting
anything — with chequing and card both ingested and the card payments **not**
counted twice.

---

## Phase 3 — Canadian rules
**Goal:** the part no other tool does.
**Effort: ~20h**

| # | Task | Est. |
|---|---|---|
| 3.1 | Versioned rules data loader + schema validation + staleness surfacing | 2h |
| 3.2 | Populate `2026.json` from canada.ca/CRA with recorded URLs and dates | 2h |
| 3.3 | `upsert_account_facts` + facts schema | 2h |
| 3.4 | **RESP engine** — per-beneficiary grant, carry-forward, max-grant contribution | 5h |
| 3.5 | RRSP + TFSA room arithmetic, incl. TFSA Jan-1 re-contribution rule | 3h |
| 3.6 | Mortgage engine — semi-annual compounding, accelerated biweekly, projections, `get_bills` | 4h |
| 3.7 | `estimate_tax` — federal + Ontario brackets, marginal RRSP effect | 2h |

**Exit criteria:** mortgage math matches a real lender schedule to the cent;
RESP grant room verified by hand against CRA rules for each child.

---

## Phase 4 — Breadth
**Goal:** useful to people who don't bank at TD.
**Effort: ~25h**

| # | Task | Est. |
|---|---|---|
| 4.1 | PDF text-layer extraction + layout-aware column reconstruction | 6h |
| 4.2 | TD credit card PDF parser | 4h |
| 4.3 | RBC + Scotiabank CSV parsers | 6h |
| 4.4 | Generic OFX/QFX parser | 3h |
| 4.5 | BMO + CIBC CSV parsers | 6h |

Parsers are embarrassingly parallel and the obvious place for outside
contributions once the repo is public.

---

## Phase 5 — Public release polish
**Effort: ~10h**

| # | Task | Est. |
|---|---|---|
| 5.1 | `test/no-network.test.ts` + `test/no-hardcoded-figures.test.ts` (doc 05 §6) + CI gate | 2h |
| 5.2 | Public README: install, config, honest privacy section, screenshots | 3h |
| 5.3 | `CONTRIBUTING.md` + a parser-authoring guide (drives contributions) | 2h |
| 5.4 | npm publish setup, `npx` entrypoint, semantic version, CHANGELOG | 2h |
| 5.5 | LICENSE, issue templates, CI on PRs | 1h |

---

## Launch timeline

Two separate questions, with very different answers.

### "When can this be on my GitHub?"

**Tonight, if you want.** A public repo containing only this spec set is a
legitimate artifact. There's no data in it, nothing to leak, and specs-first
repos attract the kind of early interest that finds design problems before you
build them. Push the specs and the `.gitignore` together, in the first commit.

### "When can others actually use it?"

| Milestone | Cumulative effort | Evenings (~2.5h) | Weekends (~6h) |
|---|---|---|---|
| Public repo, specs only | ~0h | tonight | tonight |
| **Private but working** (Phase 1) | ~17h | ~7 | ~3 |
| **Minimum publishable** (Phases 1–2 + 5) | ~47h | ~19 | ~8 |
| Canada-differentiated (+ Phase 3) | ~67h | ~27 | ~11 |
| Credible v1.0 (+ Phase 4) | ~92h | ~37 | ~15 |

Realistic calendar, allowing for life with three kids and a full-time job:

- **Working for you personally:** 2–3 weeks
- **npm `v0.1.0` others can install:** 5–7 weeks
- **v1.0 worth promoting:** 3–4 months

### The minimum publishable thing

Don't wait for all five banks. **Phases 1, 2 and 5 are a shippable `v0.1.0`:**
TD statements in, categorized spending and subscription detection out, local
only, honestly documented.

That is more than enough to be useful and to attract the parser contributions
that make Phase 4 someone else's work instead of yours. A focused tool that
does TD well beats a half-finished one that does five banks badly, and shipping
early means the architecture gets tested by real users before you've built on
top of it.

---

## Release checklist (gate for any public version)

Audited 2026-12-10 against commit fce323d; all gates pass.

- [x] `no-network` test passing in CI (static scan + runtime trap; CI green on Ubuntu/Windows × Node 22/24)
- [x] Pre-commit hook blocking private-data patterns (`.githooks/pre-commit`; same scan in CI)
- [x] Every fixture verified synthetic/redacted (all written synthetic; PDF fixtures are text specs; scan passes)
- [x] All parsers reconcile on their fixtures — where the format has balances (TD CSVs, TD Visa PDF); OFX and balance-less CSVs report `reconciliation_not_possible`; malformed fixtures intentionally do not
- [x] Rules data files marked `verified` with retrieval URLs and dates (2026.json; owner spot-check pending)
- [x] README privacy section states what *is* sent to the model, plainly
- [x] README lists the unmitigated threats from doc 06 §6
- [x] Disclaimer in README (as is, own risk, not advice, no liability), next to the Licence section, and on the project page, extension and plugin (the MIT LICENSE text itself is left standard)
- [x] `no-hardcoded-figures` test passing (no dollar figure outside `src/rules/data/`)
- [x] Only `test/fixtures/**`, `config/*.example.json` and `src/rules/data/` (public rules figures) exempt from the private-data patterns
- [x] `npm pack` contains no `data/`, `statements/`, or real fixtures (128 files; only `dist/rules/data/*.json`, which is public rules data)
