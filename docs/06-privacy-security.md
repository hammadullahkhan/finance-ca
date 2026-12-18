# 06 — Privacy, Security & Threat Model

This project handles the most sensitive non-medical data a person has. The
privacy posture is a feature, not a compliance afterthought — and it is also
the main reason someone would choose this over a cloud finance app.

## 1. The core guarantee

> **No financial data leaves the user's machine, ever, by any code path in this
> repository.**

Concretely:
- The MCP server runs locally over **stdio**. It opens no network socket.
- It makes **no outbound HTTP requests at runtime.** Not for exchange rates,
  not for telemetry, not for update checks, not for merchant lookups.
- There is no analytics, no crash reporting, no "anonymous usage statistics."
- Rules data is a **static file in the repo**, fetched at development time by
  the maintainer, never at runtime by the user's install.

### 1.1 Enforcement, not promises

A test asserts the guarantee rather than documenting it:

```ts
// test/no-network.test.ts
// Monkey-patch http/https/net/fetch to throw, then exercise every tool handler.
// Any outbound attempt fails the suite.
```

This test is a release gate. It is the single most valuable test in the project
from a user-trust standpoint, and it is the thing to point at in the README.

## 2. What the model sees vs. what is stored

An important distinction that should be stated plainly in the public README,
because users will reasonably ask:

| | Stored locally | Sent to the AI model |
|---|---|---|
| Source PDFs / CSVs | Yes | **No** |
| Full account numbers | **Never stored** | No |
| Transaction amounts, dates, merchants | Yes | **Yes — when a tool returns them** |
| Account masks (last 4) | Yes | Yes |
| T4 slips and notices of assessment (PDF) | The figures, once the user says whose; the file itself is only hashed | The figures read; **never** the name, address or SIN beside them |
| Pictures (photos, screenshots, scans) | Only what the model reads and passes back, checked; the file is only hashed | **Yes, the whole picture**, as any chat attachment is: the server has no OCR |
| Other PDFs with text (bills, receipts, slips other than a T4) | Only what the model reads and passes back; the file is only hashed | **Yes, their text**, with long numbers masked to the last 4; names and addresses on them are not removed |
| Receipts and bills | Kind, date, payee (long numbers masked), amount, category, due date | Yes, when listed; a health payee only with `include_sensitive_detail` |
| SIN | **Never stored**: a SIN written 123-456-789 is masked to its last 4 like an account number | No |

The second column is the honest part people gloss over: **tool results are sent
to the model to be reasoned over.** That is the entire point of the
architecture, and it is not a privacy leak — but it is a fact the user is
entitled to know before they install.

The README must say this in plain language, not bury it. Mitigations the server
provides:

- `get_spending_summary` returns **aggregates**, so the model can answer most
  questions without seeing individual transactions. Tool descriptions should
  steer toward it over `query_transactions`.
- Account masks are 4 digits; full numbers are never captured by any parser.
  As a backstop, the pipeline masks any run of 7+ digits (spaces allowed
  between them) to its last 4 in descriptions, failed-row text and warnings
  before anything is stored (`src/ingest/mask.ts`), so a card number in a
  description or an OFX `<BANKACCTTO>` block in a failed row is not kept.
  Text the model types is masked the same way: an account nickname, a text
  fact (`lender`), an RESP beneficiary label and a category rule's pattern (a
  masked pattern still matches the masked description). An `account_id`
  holding 7+ digits is refused by `upsert_account_facts` and
  `ingest_statement` rather than silently changed; so is a new category
  name (`set_category_rule` with `create_category`), a key later calls repeat. A statement's stored
  `source_path` is masked too: bank downloads are often named with the
  account number. Migration 6 masks these fields in a database written
  before; the `finance.db.pre-v5.bak` it leaves holds the old text.
- A file stored as a T4, notice, receipt or bill is recorded by its content hash and masked
  path (`document_files`), so it leaves the inbox list; its contents are not kept.
- A picture, or the text of a PDF no statement format fits, is sent to the model only when
  `ingest_statement` is called with its path (or the user attaches it). The README tells the user to cover anything on it they would rather the
  model did not see.
- A `redact_merchants` setting replaces merchant names with category labels in
  tool output, for users who want category-level analysis only.

### 2.1 `config/settings.json`

The only configuration file. It is gitignored; `config/settings.example.json`
is committed with the defaults below. It holds no secrets, because there are
none.

```json
{
  "statements_dir": "./inbox",
  "inbox_dir": "./inbox",
  "province": "ON",
  "sensitive_categories": ["Pharmacy", "Dental", "Vision", "Practitioners"],
  "redact_merchants": false
}
```

On startup, `sensitive_categories` is written to the `categories.is_sensitive`
flag. The list can only name existing categories; an unknown name is a startup
error, not something silently ignored. Naming all four Health sub-categories
(the default) covers the whole group: purchases filed under Health itself and
under any sub-category the user adds to it. The redaction behaviour these settings
drive is defined once, in doc 02 "Conventions".

## 3. Data handled with extra care

### 3.1 Health-adjacent spending

The default category set includes Pharmacy, Dental, Vision, and Practitioners —
necessary because they are legitimate CRA medical expense lines.

But pharmacy transactions can reveal a diagnosis. Design consequences:

- **`sensitive_categories` setting** (default: the Health subtree; §2.1).
  Transactions in these categories are returned by default with
  `category: "Health"`, the amount and the date, and with `merchant` and
  `raw_description` set to `null`.
- Text filters such as `merchant_contains` never match a redacted row, so a
  query cannot reveal a pharmacy or clinic name by whether it matches. For the
  same reason a `categories` filter naming a sensitive sub-category (Pharmacy)
  is refused; its parent (Health) may be named.
- Full detail requires either `include_sensitive_detail: true` on the call, or
  an empty `sensitive_categories` list.
- `list_potential_deductions` returns the **total** for medical expenses without
  itemizing, which is all the tax calculation needs anyway.

This costs almost nothing to implement and is the difference between a tool a
family trusts and one they don't.

### 3.2 Children's data

RESP beneficiaries are stored with a **label and birth year only** —
`{ label: "eldest", birth_year: 2010 }`. Birth year is all the grant
eligibility math requires. Full names and dates of birth are not collected,
because collecting a minor's full DOB for arithmetic that only needs the year
is gratuitous.

## 4. Filesystem discipline

| Rule | Enforcement |
|---|---|
| `ingest_statement` accepts paths **only** within the configured statements directory | Path resolution + prefix check after `realpath`, rejecting `..` traversal and symlinks or junctions pointing outside. A missing path outside the directory gets the same "outside" error as an existing one, so errors cannot reveal which files exist elsewhere. `list_pending_statements` does not follow links |
| The server writes only its database (`data/`), the inbox it makes on first start, and the files `export_transactions` writes (`exports/`) | Repository-layer assertion. With no data folder chosen, the database is in a local folder that sync services do not touch (on Windows `%USERPROFILE%\.finance-ca`, outside AppData, which a packaged client redirects into its own package), and statements and exports in Documents/finance-ca-docs, Documents being the one in the user folder, not a copy OneDrive moved (`src/default-folders.ts`). A chosen database folder inside OneDrive, Dropbox, iCloud, Google Drive or Box is reported in `storage_warning` (`list_accounts`, `list_pending_statements`) |
| `data/`, `statements/`, `config/`, `*.db`, `*.pdf`, `*.csv`, `*.ofx` are gitignored | `.gitignore`, committed before any data exists. Only exceptions: `test/fixtures/**`, `config/*.example.json`, and `src/rules/data/` (public rules figures from canada.ca, `*.json` + README only, enforced by the hook) |
| No secret or credential is read from anywhere | There are none — the project has no credentials by design |

### 4.1 Pre-commit protection

A pre-commit hook (`husky` or a plain git hook) that **blocks the commit** if
any staged file matches the private-data patterns. The failure mode this
prevents — accidentally pushing a year of bank statements to a public GitHub
repo — is severe and permanent.

This hook goes in **before** the first real statement is parsed, not later.
It is roadmap task 1.0, which also runs `git init`: the hook is useless until
the folder is a repository.

The hook and `.gitignore` agree on one exception: files under
`test/fixtures/` may be `*.csv` / `*.pdf` / `*.ofx`, because parser tests need
them. A fixture's content is still scanned (§5). Anything matching the
private-data patterns elsewhere in the tree is blocked, even if added with
`git add -f`.

## 5. Test fixtures

Fixtures are committed to a public repo, so:

- Every fixture is **synthetic or fully redacted**
- Amounts altered, merchants replaced with plausible generics, masks set to
  `0000`, no real names, no real addresses, no real account numbers
- A `test/fixtures/README.md` states their synthetic origin, so contributors
  don't assume they can drop a real statement in
- CI check: fail if a fixture contains a string matching a plausible full
  account number or a 9-digit SIN pattern

## 6. Threat model

| Threat | Mitigated? | How |
|---|---|---|
| Data exfiltrated by this project | ✅ | No network access; asserted by test |
| Accidental commit of real statements | ✅ | `.gitignore` + pre-commit hook + CI scan |
| Malicious statement file (PDF exploit, CSV injection) | ⚠️ Partial | Parse in-process with no shell execution; never `eval`; CSV values never written to a file that Excel would interpret as a formula; files over 50 MB refused; descriptions capped at 200 characters and only the first 100 failed rows kept (`src/ingest/bounds.ts`), so a junk file cannot inflate storage or tool responses |
| Supply-chain attack via npm dependency | ⚠️ Partial | Minimal dependency count; `npm audit` in CI; lockfile committed; prefer stdlib over a package |
| Another process reading `finance.db` | ❌ Not mitigated | Out of scope. Document that the DB is unencrypted and the user should rely on OS disk encryption (BitLocker / FileVault). Optional SQLCipher support is a post-v1 consideration. |
| A prompt-injected instruction inside a statement description field causing the model to act | ⚠️ Noted | Transaction descriptions are untrusted text. Tool output should be plainly structured data, and the README should note that a merchant string is data, not instruction. |
| A regular expression in `set_category_rule` (from a model acting on injected text) that backtracks exponentially and, being stored, hangs every later start | ✅ | User patterns run on V8's linear-time regex engine (`src/categorize/safe-regex.ts`); backreferences and lookaround are refused |
| Financial data in the server's stderr, which MCP hosts keep on disk (e.g. Claude Desktop's `mcp-server-*.log`) | ✅ | All diagnostics go through `logError()` (`src/log.ts`): error name, a shortened message with long numbers masked, and stack frames only — never an error's own properties or its cause's (a CSV parser error carries the whole offending row). Rule failures log the rule id, not the pattern. ESLint bans `console` elsewhere in `src/`; normal operation writes nothing |
| Someone else's statements ingested by mistake | ❌ | Single-user tool; no mitigation attempted |

The two honest ❌ rows belong in the public README. A security section that
lists only solved problems is not credible.

## 7. Dependency policy

Every dependency is a supply-chain risk in a project that touches financial
data. Policy:

- A dependency must be justified in the PR that adds it
- Prefer zero-dependency or single-purpose packages over frameworks
- No dependency that itself makes network calls
- Lockfile committed; CI fails on `npm audit` high/critical
- Target: **under 15 production dependencies**

## 8. Licence and liability

MIT, with the standard warranty disclaimer, plus an explicit statement in both
the README and `LICENSE` region:

> This software reports on financial records you supply. It is not financial,
> tax, or legal advice. Figures are estimates and may be wrong. Verify anything
> that matters against your financial institution and the CRA, and consult a
> qualified professional before acting.

This is accurate rather than defensive: the server genuinely only reports, and
saying so clearly is consistent with the architecture.
