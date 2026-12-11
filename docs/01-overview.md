# 01 — Overview, Scope & Architecture

## 1. Problem statement

Answering "how are my finances actually doing?" today means manually opening six
PDFs, eyeballing a credit card statement, guessing at categories, and keeping a
mental model of RRSP room. The data exists but it is unstructured, scattered
across institutions, and formatted differently by each one.

An AI assistant could reason about all of it competently — *if it could read it
in a structured form.* That is the only gap this project closes.

## 2. Goals

1. **Ingest** Canadian bank/credit card statements (PDF and CSV) from the big
   five banks and normalize them into one transaction schema.
2. **Categorize** transactions reliably, with user-correctable rules that
   persist.
3. **Model** Canadian-specific financial structures: registered account room
   (RRSP / TFSA / RESP / FHSA), mortgage terms with renewal, provincial tax
   brackets.
4. **Expose** all of the above as MCP tools so an assistant can query it
   conversationally.
5. **Keep every byte of personal data on the user's own machine.**

## 3. Non-goals

Explicitly out of scope. Each of these is a deliberate decision, not an
oversight.

| Non-goal | Why |
|---|---|
| Generating investment or tax advice in server code | The model does the reasoning. Hard-coding advice makes the server brittle, opinionated, and legally fraught. |
| Screen-scraping bank logins / storing banking credentials | Unacceptable security posture. Credentials never touch this project. |
| Executing any transaction | Read-only, permanently. No payments, no transfers, no trades. |
| A hosted/SaaS version | Cloud-hosting other people's financial data is a different project with a different risk profile. |
| Multi-user accounts, auth, tenancy | Single-user, single-machine by design. |
| Being a tax filing tool | It can surface deductions you may have missed. It does not file, and it is not a substitute for an accountant. |

## 4. Architecture

Three layers. Only the middle one is published.

```
┌─────────────────────────────────────────────────────────┐
│  LAYER 3 — Private data (local only, .gitignore'd)      │
│  ./data/finance.db        parsed transactions, balances │
│  ./statements/            source PDFs and CSVs          │
│  ./config/rules.json      user's categorization rules   │
│  ./config/settings.json   dirs, province, privacy flags │
└─────────────────────────────────────────────────────────┘
                            ▲
                            │ reads / writes
                            ▼
┌─────────────────────────────────────────────────────────┐
│  LAYER 2 — mcp-canadian-finance  ◄── THE OPEN SOURCE    │
│                                                         │
│   ingest/      statement parsers, one per bank+format   │
│   categorize/  rule engine + merchant normalization     │
│   rules/       CRA + mortgage calculators, versioned    │
│   store/       SQLite repository layer                  │
│   server/      MCP tool definitions and handlers        │
└─────────────────────────────────────────────────────────┘
                            ▲
                            │ MCP (stdio)
                            ▼
┌─────────────────────────────────────────────────────────┐
│  LAYER 1 — Any MCP client (Claude desktop, etc.)        │
│  Does ALL reasoning, summarizing, and suggesting.       │
└─────────────────────────────────────────────────────────┘
```

### 4.1 The key architectural principle

> **The server reports. The model reasons.**

Every tool returns facts: amounts, dates, categories, totals, rule outputs.
No tool returns a sentence of advice. If a tool is ever tempted to return
`"suggestion": "you should cut back on dining"`, that is a design failure —
it should return the dining total and let the model draw the conclusion.

This matters for three reasons:
- The model's reasoning improves over time without the server changing.
- The server stays testable: every output is a deterministic number.
- A tool that reports data is a very different liability profile from a tool
  that dispenses financial advice to strangers.

## 5. Tech stack

| Concern | Choice | Rationale |
|---|---|---|
| Language | **TypeScript (Node 22.13+)** | Matches existing stack in this codebase; official MCP SDK is TypeScript-first. |
| MCP framework | `@modelcontextprotocol/sdk` | Official SDK, stdio transport. |
| Storage | **SQLite** (`better-sqlite3`) | Single file, zero-config, synchronous — ideal for a local single-user server. |
| Schema/validation | **Zod** | MCP tool input schemas; runtime validation of parsed statement rows. |
| PDF text extraction | `pdf-parse` / `pdfjs-dist` | Start with text-layer extraction. OCR deferred to Phase 4. |
| CSV | `csv-parse` | Streaming, handles the banks' inconsistent quoting. |
| Money arithmetic | **Integer cents** (`bigint` or `number` of cents) | Never floats. `0.1 + 0.2` problems in a finance tool are unacceptable. |
| Dates | **ISO-8601 strings** (`YYYY-MM-DD`) | No timezone ambiguity; statements have no time component. |
| Testing | `vitest` | Fast, TS-native. |

### 5.1 Hard rules on money and dates

These are non-negotiable and should be enforced in code review:

- **All monetary values are integers representing cents.** A transaction of
  $45.30 is stored and passed as `4530`. Formatting to dollars happens only at
  the final presentation boundary in tool output.
- **Signs are consistent:** money leaving the user is **negative**, money
  arriving is **positive** — regardless of how the source statement signs it.
  Credit card statements in particular often invert this; the parser normalizes.
- **Dates are `YYYY-MM-DD` strings, no times, no `Date` objects in storage.**
  "Today" is the local calendar date of the machine the server runs on (the
  user's), via `localDate()`; the clock's UTC date would be tomorrow every
  Canadian evening, and next year on December 31.
- **Rates are not money.** Interest rates, grant match rates and tax rates are
  plain numbers (`4.89` means 4.89%). Math that combines a rate with money
  (periodic interest, a grant match, tax on a bracket) is done in floating
  point **inside one `money.ts` function** and turned back into integer cents
  immediately by `roundCents()`.
- **One rounding rule: half away from zero, to the cent** (`roundCents(2.5)` is
  `3`, `roundCents(-2.5)` is `-3`). It is applied at the point where a real
  institution would round:
  - Mortgage: each period's interest is rounded, then
    `principal = payment − interest`. The payment amount comes from the
    lender, not from a formula.
  - Tax: each bracket's tax is rounded, then summed.
  - Grants: the match on each year's contribution is rounded.

  If a lender's published schedule disagrees with this rule (some round
  interest down), the lender's convention wins. It is then recorded as an
  option on the mortgage facts, never hard-coded.

## 6. Repository layout

```
mcp-canadian-finance/
├── README.md
├── .gitignore
├── package.json
├── tsconfig.json
├── docs/                      # this spec set
├── src/
│   ├── index.ts               # MCP server entrypoint (stdio)
│   ├── server/
│   │   ├── tools/             # one file per MCP tool
│   │   └── register.ts
│   ├── ingest/
│   │   ├── registry.ts        # bank+format → parser resolution
│   │   ├── detect.ts          # sniff which bank a file came from
│   │   └── parsers/
│   │       ├── td-chequing-csv.ts
│   │       ├── td-visa-pdf.ts
│   │       └── ...
│   ├── categorize/
│   │   ├── engine.ts
│   │   ├── merchants.ts       # merchant string normalization
│   │   └── default-rules.ts
│   ├── rules/
│   │   ├── registered/        # RRSP, TFSA, RESP, FHSA
│   │   ├── mortgage/
│   │   ├── tax/               # federal + provincial brackets
│   │   └── data/              # versioned YEARLY limit data (see doc 05)
│   ├── store/
│   │   ├── schema.sql
│   │   ├── migrate.ts
│   │   └── repositories/
│   └── money.ts               # cents helpers — the ONLY place money math lives
├── test/
│   └── fixtures/              # REDACTED sample statements only (see doc 06)
├── config/                    # gitignored except *.example.json — user rules + settings
└── data/                      # gitignored — the user's actual database
```

## 7. Success criteria for v1

v1 is done when, with a year of statements ingested, the assistant can answer
all of these correctly without the user pasting anything into chat:

1. "What did I spend on groceries each month this year?"
2. "What subscriptions am I paying for?"
3. "Which recurring charge went up the most?"
4. "How much RESP grant room do my kids still have?"
5. "What's my mortgage balance at renewal if I keep current payments?"
6. "What were my five largest non-recurring expenses last quarter?"
