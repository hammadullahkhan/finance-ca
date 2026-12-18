# 04 — Statement Parser Architecture

The parsers are the reusable public value of this project. Everything else is
plumbing or arithmetic; this is the part nobody has done well for Canada.

## 1. The parser contract

Every parser implements one interface. No exceptions — this is what makes the
registry and the test harness work.

```ts
export interface StatementParser {
  readonly id: string;              // 'td-visa-pdf'
  readonly version: number;         // bump on any behaviour change
  readonly institution: Institution;
  readonly format: StatementFormat;

  /** Cheap check: could this parser handle this file? 0..1 confidence. */
  detect(input: ParserInput): Promise<DetectionResult>;

  /** Full parse. Must be pure: same bytes in, same rows out. */
  parse(input: ParserInput): Promise<ParseResult>;
}

export interface ParserInput {
  bytes: Buffer;
  filename: string;
  text?: string;            // pre-extracted text layer for PDFs
}

export interface ParseResult {
  accountHint: {
    institution: Institution;
    kind: AccountKind;
    mask?: string;          // last 4 digits ONLY
  };
  period: { from: string; to: string } | null;
  /** 'statement' = printed on the document; 'derived_from_rows' = first/last
   *  row date of a date-range export. Drives the overlap rule (doc 02). */
  periodSource: 'statement' | 'derived_from_rows';
  openingBalanceCents: number | null;
  closingBalanceCents: number | null;
  rows: ParsedRow[];
  failedRows: FailedRow[];
  warnings: ParserWarning[];
}

export interface ParsedRow {
  txnDate: string;          // YYYY-MM-DD
  postedDate?: string;
  amountCents: number;      // NEGATIVE = money out, normalized by the parser
  rawDescription: string;
}
```

### 1.1 Parser responsibilities

A parser **must**:
- Normalize sign so outflow is negative, *regardless of source convention*
- Resolve dates to full ISO, inferring the year from the statement period when
  the row only shows `MMM DD` (a very common Canadian PDF pattern)
- Return `openingBalanceCents` and `closingBalanceCents` from the statement
  header/footer when present
- Put every row it could not parse into `failedRows` with the raw line — never
  silently drop a line
- Refuse a non-CAD account (OFX `CURDEF`, a CSV's foreign-currency amount
  column) with the reason, rather than return its amounts as CAD: totals are
  summed in Canadian dollars and no exchange rate is looked up. A foreign
  purchase on a CAD account is already in CAD and is unaffected
- Read a date as an export prints it or as Excel rewrites it on saving
  (`parseExportDate()`): year first ("2026-11-03", "2026/11/3"), a named month
  in English or French, short or full ("03-Nov-26", "3 novembre 2026",
  "Nov 3, 2026"), or day and month as numbers ("11/03/2026", "11-03-2026",
  "11/3/26"; a two-digit year is 20YY). Dotted dates are refused. Skip rows whose cells
  are all empty (Excel leaves ",,,," rows)
- Read slash dates in the order the whole file shows (`slashDateOrder()` in
  `dates.ts`): a first number above 12 anywhere means day/month, a second
  above 12 month/day, both a refused file; if no number decides, the reading
  that keeps the rows in date order wins, else month/day with a
  `date_order_assumed` warning. Never row by row: a day-first file would be
  half swapped (03/11 → March 11) and half refused
- Read amounts with `parseStatementAmount()` (`money.ts`): English forms, and
  French ones where unambiguous ("12,34", "1 234,56", "12,34 $"; a comma with
  exactly two digits after it, in text with no period). Anything else is
  refused by `parseCents`, never guessed
- Split fields on the separator the file uses (`detectDelimiter()`): comma,
  semicolon (French-locale Excel, where the comma is the decimal separator) or
  tab; the one that splits the sample rows into one consistent, largest field
  count wins, a tie keeps the comma
- Read text with `decodeText()` in every parser, OFX included (decide by the
  bytes, never by a declared charset: banks declare 1252 and send UTF-8)
- Read text with `decodeText()` (`parsers/shared/decode.ts`): UTF-16 when a
  UTF-16 byte-order mark says so; UTF-8 when the
  bytes are valid UTF-8 (a byte-order mark is dropped), otherwise Windows-1252,
  which Excel on Windows and French exports use. The same rows in any of these
  encodings give the same descriptions and natural keys

A parser **must not**:
- Categorize anything (that's `categorize/`)
- Touch the database
- Capture full account numbers, names, addresses, or any identifier beyond a
  4-digit mask

## 2. Reconciliation — the correctness gate

```
openingBalanceCents + Σ rows.amountCents === closingBalanceCents
```

This single assertion catches almost every parser bug: a missed row, a
sign flip, a decimal misread, a duplicated page. The ingest pipeline computes it
and stores `balance_reconciles`.

**When it fails, the ingest still stores the data but flags the batch**, and
every aggregate tool that includes that batch returns a
`coverage_warning`. The model must surface this. A finance tool that quietly
reports wrong totals is worse than one that reports nothing.

The credit card exception: some card statements express the closing balance as a
positive amount owing. The parser normalizes to the convention that a credit
card balance is **negative** (a liability) before reconciling.

## 3. Bank format registry

Each cell is a separate parser module with its own fixtures. Cells name the
**roadmap task** (doc 07) that builds the parser, so this table and the roadmap
cannot disagree. "post-v1" means planned but not scheduled, and a good first
contribution. "—" means not planned.

| Institution | Chequing CSV | Chequing PDF | Card CSV | Card PDF |
|---|---|---|---|---|
| **TD** | **1.5** | post-v1 | **2.1** | 4.2 |
| RBC | 4.3 | post-v1 | 4.3 | post-v1 |
| Scotiabank | 4.3 | post-v1 | 4.3 | post-v1 |
| BMO | 4.5 | post-v1 | 4.5 | post-v1 |
| CIBC | 4.5 | post-v1 | 4.5 | post-v1 |
| Tangerine | post-v1 (built 2026-12-10) | — | — | — |
| Generic OFX/QFX | 4.4 (all account kinds) | — | — | — |
| General PDF reader | — | built 2026-12-16 (§3.2) | — | built 2026-12-16 (§3.2) |

Status (2026-12-10): all of the above through 4.5 are implemented, and Tangerine
chequing CSV (`Transaction date,Transaction,Name,Memo,Amount`, signed amounts).
Its file names no account and no account type, so every Tangerine file is read
as chequing. The TD
chequing and card CSVs were checked against real downloads on 2026-12-13 (see
§3.1). Every other bank layout except OFX is **PROVISIONAL** (from memory): RBC/Scotiabank/BMO/CIBC
layouts live in `src/ingest/parsers/banks.ts` on a shared column-mapped reader
(`shared/mapped-csv.ts`), so correcting one after seeing a real export is a
layout edit plus a version bump. Those CSVs and OFX carry no opening balance:
`reconciliation: 'not_possible'` (see doc 02, `balance_reconciles = null`).
OFX `LEDGERBAL` is the balance at download. When its date is not the export's
last day it is the closing balance only if no row was posted after it; otherwise
it is stored as the balance of its own date (`balanceAsOf`, warning
`balance_date_differs`) and the batch has no closing balance (parser version 2).
The bank of an OFX file comes from its `FI` block or, without one, from `BANKID`
when that is a Canadian institution number: three digits (`004`), or the
electronic routing form 0 + institution + transit (`000412345`). Whether the
banks fill `BANKID` that way is not checked against real files yet.

OFX is generic (`generic: true`): naming a bank does not exclude it. A file
holding several accounts is refused, never merged.

PDF (4.1; works the same in plain Node and inside Claude Desktop, see `test/e2e/extension.test.ts`): `src/ingest/pdf/layout.ts` (pdfjs-dist 6.x, pinned ≥ 6.2.108 for
GHSA-hq66-cqwq-w95j, which raised the Node floor to 22.13) groups the text
layer into lines and column cells; the pipeline extracts it before detection
and passes it as `ParserInput.pdf`. PDF fixtures are text specs rendered by
`test/helpers/make-pdf.ts` at test time, so no binary fixture is committed.

TD card CSV is in Phase 2 because subscriptions mostly bill to the credit card:
the Phase 2 exit criteria ("list your subscriptions") cannot be met from
chequing alone. TD chequing PDF is post-v1 because the CSV covers the same
data.

**Start with TD CSV.** It is the simplest format, it's the user's own bank, and
it proves the whole pipeline end to end before PDF extraction complexity enters.

### 3.1 Known TD CSV characteristics

TD's chequing CSV export is headerless with separate debit and credit columns:

```
11/14/2026,LONGO'S #27 BRAMPTON ON,89.30,,4823.10
```

- Column order: `date, description, debit, credit, running_balance`
- **No header row** — format must be inferred from shape
- Date format `MM/DD/YYYY` (card) or `YYYY-MM-DD` with every field quoted
  (chequing); both are read from either
- Debit and credit in separate columns, both positive; exactly one populated
- Running balance in the final column — *free reconciliation on every row*, a
  significant advantage worth exploiting in this parser's tests

**Period and balances.** A CSV export is a date range the user picked, not a
statement, so it has no printed period and no opening/closing balance. The
parser derives them from the rows, after putting them in date order (real
chequing files are oldest-first and card files newest-first; the parser accepts
either):

- `period` = `{ from: first row's date, to: last row's date }`,
  `periodSource: 'derived_from_rows'`
- `openingBalanceCents` = first row's running balance − first row's amount
- `closingBalanceCents` = last row's running balance
- **Per-row check:** `balance[i] === balance[i-1] + amount[i]` for every row. A
  row that breaks the chain goes into `warnings` with its line number, because
  it points at the exact row that was misread.

Deriving the opening balance from the first row means the whole-file
reconciliation can pass even if the first row's amount was misread. The
per-row check is what catches that case, so it is required, not optional.

> **Checked 2026-12-13** against eight real downloads (two chequing, six card):
> no failed row, no break in the running balance, and every file reconciles. The
> card CSV has the same columns; its balance is the amount owing, and its files
> are cut by posting date while the rows show the purchase date. Bank formats
> change without notice, so a future misread may mean TD changed the layout.

### 3.2 PDF strategy

Three tiers, in order of preference:

1. **Text layer extraction** (`pdfjs-dist`) — works for most modern Canadian
   bank statements, which are generated not scanned. Positional text with x/y
   coordinates lets the parser reconstruct columns reliably.
2. **Layout-aware line grouping** — cluster text items by y-coordinate into
   rows, then by x-ranges into columns. Needed because naive text extraction
   interleaves columns.
3. **OCR** (`tesseract.js`) — deferred to Phase 4. Only needed for scanned
   statements, which are rare for recent periods.

Per-bank, per-format parsers with tight fixtures are preferred: they are more
work up front and dramatically more reliable.

**General reader (decision, user, 2026-12-16).** Older history at most banks
exists only as monthly PDF statements, and a parser per bank waits on real
samples. `src/ingest/parsers/generic-pdf.ts` (`general-chequing-pdf`,
`general-credit-card-pdf`, `generic: true`) reads a PDF no dedicated parser
knows, under rules that replace the old "no generic PDF parsing" rule:

- It finds the statement period (a line naming it, "Mar 5 to Apr 4, 2026", or
  the first line with two full dates in order), the opening and closing
  balances by label, and every line that starts with a date and ends with
  amounts; a line with amounts under a dated one is another row of that day.
  Rows outside the period (a card: up to 31 days before it) are refused.
- Signs: a printed running balance decides (the change must equal the amount);
  otherwise the column under which the amount sits (withdrawals, deposits);
  on a card, purchases print positive and credits with "-", "CR" or brackets.
  Day/month and month/day dates are both tried and the period decides; a date
  that fits twice is a failed row.
- Card or bank account, and savings, are read from the lines above the first
  row only: a bank account's rows name cards and other accounts.
- **The gate:** `parse()` throws, so nothing is stored, unless an opening and
  a closing balance printed on the statement bracket every row exactly. This
  departs from §2 (store and flag) on purpose: a flagged guess at an unknown
  layout is not worth keeping, and the reply gives the figures.
- Detection confidence 0.65: below any bank parser that knows its file (0.9),
  above the 0.6 that asks the user. Each stored batch carries the warning
  `general_pdf_reader`.

### 3.3 Pictures: read by the assistant, checked by the server (decision, user, 2026-12-16)

A photo, a screenshot or a scanned PDF has no text for any parser, and the
server has no OCR: a recognition engine is a large dependency, reads worse
than the model, and the check below catches its mistakes anyway. The
assistant reads the picture and passes the figures to `ingest_statement` as
`transcription` (doc 02). `src/ingest/transcription.ts` turns them into a
parser (`transcribed-image`, `generic: true`), so they go through the same
account, overlap, dedup and storage steps as a file.

- **The gate** is the general reader's: opening + every row = closing, to
  the cent, or nothing is stored and the error gives the difference. One
  misread digit or missed row breaks the sum. Rows outside the period (a
  card: up to 31 days before it) are refused as misread dates.
- Every sign reversed still adds up (-o - rows = -c). On a card that shows
  as most rows positive with a positive closing balance, and is refused.
- What the sum cannot catch: two errors that cancel, a misread date inside
  the period, a misread description. The batch says where it came from
  (warning `transcribed_from_image`).
- Only pictures and PDFs without text are accepted as pages: a file the
  server can read goes through its parsers, so its figures are the bank's.
- Each page is recorded (`batch_pages`, migration 13), so a statement
  photographed as three pages leaves the inbox list whole. With no pages
  (pictures shown in the conversation), the figures are the content hash.
- Privacy: a CSV or PDF stays on the computer and the model sees only what
  tools return. A picture is shown to the model whole, as any chat
  attachment is, including what else is on the page (a name, an address).

### 3.4 T4 slips and notices of assessment (decision, user, 2026-12-16) — PROVISIONAL

`src/ingest/tax-docs.ts` reads the text of a T4 or a notice of assessment PDF; the pipeline asks it before any
statement parser. Written from CRA's published box numbers (RC4120) and the wording of the notice's RRSP deduction
limit statement, not from a real file: it stays PROVISIONAL until checked against real (altered) ones.

- **Detection:** a notice says "Notice of assessment" (or reassessment, or the French); a T4 says "T4" and
  "Statement of Remuneration Paid" (or the French).
- **T4:** each box number on a line is followed by its amount before the next box number ("14 Employment income
  65,000.00 22 Income tax deducted 12,345.67"). Boxes 14, 16/17, 16A/17A, 18, 22, 55 fill `record_income_slip`;
  20, 44, 46, 52 are reported. The same box with two different amounts (two slips in one file) is a problem, not
  a guess. The year comes from a "Year" label. A box number inside an amount is not a box: French slips
  group thousands with a space, so "16 500,00" is one amount, not box 16. A box printed straight before
  its amount with no label ("14 120,000.00") is then ambiguous and left unread, rather than guessed.
- **Notice:** the RRSP statement names two years; the latest is the one stated. The gate is the statement's own
  arithmetic: deduction limit - unused contributions = available contribution room.
- Only figures leave the server; the name, address and SIN printed beside them never do (rule 8). A SIN written
  with dashes is masked like an account number wherever text is stored.
- Nothing is stored on the first call: the second says whose it is (`payer`, or the RRSP `account_id`).
- Pictures of either go through the assistant: `record_income_slip` or `upsert_account_facts` with
  `source_file`. Receipts and bills too, with `ingest_statement` `document`.

## 4. Detection pipeline

```
file → sniff extension
     → extract text (if PDF)
     → run all parsers' detect() in parallel
     → rank by confidence
     → if top confidence < 0.6 → ask the user which bank, don't guess
     → parse with winner
     → reconcile
     → store
```

`detect()` should be cheap: look for the institution's name, a known header
signature, a characteristic column count. It must not do a full parse.

## 5. Merchant normalization

Separate from categorization and reusable on its own. Bank descriptions are
hostile:

```
"LONGO'S #27 BRAMPTON ON"        → Longo's
"SQ *THE COFFEE PLACE"           → The Coffee Place
"AMZN MKTP CA*2H4XY1"            → Amazon
"TIM HORTONS #4821 BRAMPTON ON"  → Tim Hortons
"PAYPAL *NETFLIX"                → Netflix
```

Pipeline:
1. Strip known processor prefixes — `SQ *`, `PAYPAL *`, `POS `, `IDP PURCHASE`
2. Strip trailing store numbers — `#\d+`
3. Strip trailing `CITY PROV` where PROV is a Canadian province code
4. Strip transaction reference noise — trailing alphanumeric blobs
   Codes a bank changes on every payment are dropped too: a masked reference
   glued to the front (`…0412RBC PYT MTG`), a transfer code (`AB123 TFR-TO C/C`),
   an e-transfer code (`E-TFR ***aB1`). Otherwise each payment is a new payee.
5. Look up a curated **Canadian merchant alias table** (ships with the repo —
   this is a genuinely valuable community asset)
6. Title-case the remainder

Keep the alias table as a plain JSON file so contributors can PR additions
without touching code: `src/categorize/merchant-aliases.json`. Each entry is
`{ match, merchant, category? }`; `match` is a prefix of the cleaned,
upper-cased description that must end on a word boundary (`METRO` does not
match `METROLINX`), and the longest match wins. An entry with a `category`
becomes a default rule (priority 300); keyword defaults are priority 200 and
user rules 100, so the user always wins.

Every keyword default carries its French form (PAIEMENT VISA, VIREMENT ENTRE
COMPTES, DÉPÔT DIRECT, FRAIS MENSUELS, INTÉRÊTS, ...): a missed card payment or
transfer is counted as spending. An Interac e-transfer (VIREMENT INTERAC) is a
payment to someone else and is deliberately not a transfer. Cleaning folds
accents (CAFÉ → CAFE), so a merchant printed both ways is one merchant; an
alias can give the accented display name. Merchant rules and the merchant
filter fold their text the same way, so "Café" finds "Cafe Depot".

Stored names are re-derived at the next start whenever the table or the
normalizer changes. An entry added later carries `since` (the table version), and
a user rule written against the name shown before it still matches.

The health keywords (pharmacy, dental, vision, practitioners; English and
Quebec French) lean wide on purpose: a health charge they miss is shown with
its merchant, while a false match only hides one. When a new version changes
the default rules, the server does at startup what an applied `recategorize`
does (categories, transfer pairs, recurring charges), so rows stored before a
rule existed are redacted everywhere without the user running it. At 60,000
rows this takes about 1 s, once per upgrade; an unchanged start takes ~10 ms.

## 6. Testing requirements

Non-negotiable for every parser:

- **At least 3 fixtures** per parser: a typical statement, an edge case
  (period boundary, year rollover), and a known-malformed input
- **Reconciliation asserted** on every non-malformed fixture
- **Fixtures are redacted** — synthetic amounts, fake merchants, no real
  account masks, no real names. See doc 06. Fixtures live only under
  `test/fixtures/`, the one place `.gitignore` and the pre-commit hook allow
  `*.csv` / `*.pdf` / `*.ofx` files (doc 06 §4.1).
- **Golden-file tests**: parse → compare to committed expected JSON. Any
  behaviour change must bump `parser.version` and update the golden file in the
  same commit.
