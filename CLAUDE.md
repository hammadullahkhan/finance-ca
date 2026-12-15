# CLAUDE.md — finance-ca

Project context for Claude Code. This file is the summary and the rules that
must not be broken. The full spec is `docs/01`–`07` (~80 KB): read only the
section the current task needs (grep for it), never the whole set.

## What this is

An MCP server giving an AI assistant structured, read-only access to the user's
own Canadian financial data (bank/credit card statements, bills, mortgage,
registered accounts) so the **model** can reason over it.

Packaged three ways from one server: the npm package, a Claude Desktop extension
(`.mcpb`, `npm run build:extension`), and a Claude Code plugin (`plugin/`: skills plus a
launcher that installs the npm package; marketplace in `.claude-plugin/`). The plugin's
version is the package's (`test/plugin.test.ts`).

**Status, next task, decisions and what is waiting on the user:** `PROGRESS.md`
— read it first when resuming. Run `npm run check` (typecheck, lint, tests)
before starting and once at the end of a task; run single test files in
between. Push to GitHub once a day, not per commit.

## Stack

TypeScript (Node 22.13+) · `@modelcontextprotocol/sdk` (stdio) · SQLite via
`better-sqlite3` · Zod · vitest. Strict TS, no `any`.

## Non-negotiable rules

1. **The server reports, the model reasons.** No tool returns advice, a
   suggestion, or a recommendation. If a tool is about to return
   `"you should…"`, return the underlying numbers instead. No tool is named
   `suggest_*`, `advise_*`, `recommend_*`, or `should_i_*`.

2. **Money is integer cents. Never floats.** All money math lives in
   `src/money.ts`. No `REAL` column exists in the schema. $45.30 is `4530`.
   Rates may be floats; rate × money happens only inside `money.ts` and is
   rounded straight back to cents by `roundCents()`, which rounds half away
   from zero (doc 01 §5.1).

3. **Sign convention: money out is negative, money in is positive** — always,
   regardless of what the source statement does. Parsers normalize this.

4. **Dates are `YYYY-MM-DD` strings.** No `Date` objects in storage, no times,
   no timezones.

5. **No network access at runtime.** The server opens no socket and makes no
   HTTP request — no telemetry, no update check, no rate lookup. This is
   enforced by `test/no-network.test.ts`, which is a release gate.

6. **No dollar figure anywhere outside `src/rules/data/*.json`.** Tax limits,
   brackets, grant rates and age cutoffs change by policy. They live in
   versioned, provenance-stamped data files only.
   `test/no-hardcoded-figures.test.ts` enforces this; its exact rules are in
   doc 05 §6.

7. **Never guess registered-account contribution room.** Room comes from the
   user's CRA figure via `upsert_account_facts`; the server only does
   arithmetic forward from it. Guessing causes over-contribution penalties.

8. **Never capture a full account number.** Last 4 digits only, in
   `accounts.mask`. Same for names and addresses — not collected.

9. **Ingestion is idempotent and never silently double-counts.** Content hash
   per file, natural key per transaction, explicit period-overlap guard
   (`replace_batch_id` for statements, natural-key dedup for date-range
   exports). Transfers between the user's own accounts (`is_transfer`) are
   excluded from every spending aggregate by default.

10. **Reconciliation is the correctness gate.**
    `opening + Σ amounts === closing`. On failure, store but flag the batch and
    surface `coverage_warning` in every dependent aggregate.

## Privacy rules that affect code

- `data/`, `statements/`, `config/`, `*.db`, `*.pdf`, `*.csv`, `*.ofx` are
  gitignored. The only exceptions are `test/fixtures/**`,
  `config/*.example.json` and `src/rules/data/` (public rules figures). The pre-commit hook blocking these must exist
  **before** the first real statement is parsed.
- All test fixtures are synthetic or fully redacted, and live only in
  `test/fixtures/`. Never commit a real statement, even partially.
- Health-subtree categories (Pharmacy, Dental, Vision, Practitioners) suppress
  the merchant string in tool output by default — pharmacy data can reveal a
  diagnosis. Detail requires `include_sensitive_detail: true`. Text filters
  never match a redacted row.
- RESP beneficiaries store `label` + `birth_year` only. Grant math needs the
  year; it does not need a child's name or full date of birth.

## Build order

Phases in order (`docs/07-roadmap.md`); do not skip ahead. PDF parsing is
Phase 4.

## Parsers

Fixtures are synthetic. The TD format notes in `docs/04-statement-parsers.md`
§3.1 are from memory: a parser stays marked PROVISIONAL until checked against
real export lines (altered amounts/merchants) supplied by the user.

## Before coding the rules engine

Pull current-year figures directly from canada.ca / CRA pages, record the URL
and retrieval date in the data file, and set `status: "verified"`. Do not
populate these from memory, from this repo's docs, or from a blog post.

## Testing expectations

- Every parser: ≥3 fixtures (typical, edge case, malformed), reconciliation
  asserted, golden-file comparison. CSV parsers with a running-balance column
  also check the balance row by row. Behaviour change ⇒ bump `parser.version`
  and update the golden file in the same commit.
- Mortgage math: validated against a real lender amortization schedule, to the
  cent.
- Every registered-account rule: a worked example with a comment citing the CRA
  page it came from.

## Dependency policy

Under 15 production dependencies. Each one justified in the PR that adds it.
No dependency that makes network calls. Lockfile committed.
