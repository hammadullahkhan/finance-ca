# Writing or fixing a statement parser

A parser turns one bank export into rows the server can store. It never touches
the database: the ingest pipeline (`src/ingest/pipeline.ts`) does hashing,
de-duplication, reconciliation and storage.

## 1. Decide which kind you need

| The export is… | Start from |
|---|---|
| A CSV with a header row or fixed columns, **no balance column** | a `Layout` in `src/ingest/parsers/banks.ts` (no new code) |
| A CSV of date, description, debit, credit, running balance | `src/ingest/parsers/shared/debit-credit-balance-csv.ts` (TD) |
| An OFX or QFX download | already handled by `src/ingest/parsers/ofx.ts` |
| A PDF with a text layer | a new parser reading `input.pdf` (see `td-credit-card-pdf.ts`) |

Fixing an existing CSV layout is usually a one-line change to its `Layout`
(header names, date format, sign rule).

## 2. The contract

`src/ingest/types.ts`:

```ts
interface StatementParser {
  id: string;            // 'rbc-chequing-csv'
  version: number;       // bump whenever output changes
  institution: Institution;
  format: StatementFormat;
  detect(input): { confidence: number; reason: string };  // 0..1, cheap
  parse(input): ParseResult;
}
```

`ParseResult` rules:

- **Sign:** money out negative, money in positive. Card purchases are negative,
  and payments to the card are positive.
- **Balances:** an amount owed (card, line of credit) is **negative**.
  `openingBalanceCents` and `closingBalanceCents` are `null` if the file
  doesn't print them. If the format can never have an opening balance, set
  `reconciliation: 'not_possible'`.
- **Period:** a statement with a printed period uses `periodSource: 'statement'`.
  A date-range download uses `'derived_from_rows'`.
- **Account:** `accountHint.mask` is the **last 4 digits only**. Never put a
  full number anywhere in the result, including `failedRows[].raw`. The
  pipeline also cleans and masks every text field after parsing
  (`src/ingest/mask.ts`: control characters removed, then 7+ digit runs and
  12+ digit numbers written in dashed, dotted or spaced groups keep their last
  4), but that is a backstop, not a licence.
- **Bad rows:** never drop a row silently. Put it in `failedRows` with its line
  and a reason, and keep parsing. Throw only when the whole file can't be read
  (wrong structure, several accounts in one file), with a message a user can
  act on.

## 3. Detection

`detect` runs on every file against every parser. The registry
(`src/ingest/registry.ts`) picks the top match, and asks the user instead when
the top score is below 0.6 or within 0.1 of the runner-up. Look at structure
(headers, column count, date shape), not only the filename. Return 0 for files
that aren't yours, and add your parser to `PARSERS`. The bank CSV tests assert
that each fixture is picked unambiguously from **all** parsers. Run them to
catch collisions.

## 4. Fixtures and tests

- At least three **synthetic** fixtures in `test/fixtures/<parser>/`:
  - a typical file;
  - an edge case (year rollover, a refund, a posting date, a quoted comma, a
    second page);
  - a malformed file (bad date, bad amount, missing field).
- PDFs: write a text spec and render it with `test/helpers/make-pdf.ts` at test
  time. Don't commit binary PDFs.
- Golden files: `expect(JSON.stringify(result, null, 2) + '\n').toMatchFileSnapshot(...)`.
  The first run writes them; review them line by line before committing.
- Assert reconciliation when the format has balances. Where there's a running
  balance, also check it row by row.
- Run `npm run check:private-data` before pushing.

## 5. Provisional until checked

A layout written without a real export is marked **PROVISIONAL** in its file
header. It loses that label only after someone checks it against real export
lines, with amounts and merchants changed. Say in the PR what you checked
against, such as "RBC chequing CSV downloaded 2026-12, 40 rows".
