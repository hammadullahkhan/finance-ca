# 02 — MCP Tool Surface

This is the contract between the server and the model. It is the most important
document in the spec set: the tool names and descriptions are what the model
reads to decide what to call, so they are part of the product, not an
implementation detail.

## Conventions

- **Bad arguments are errors, never empty results.** Every read tool refuses
  a `from` after `to`, an `account_id` / `account_ids` value that is not a
  stored account (the error lists the stored ids) and a `categories` name that
  is not a stored category (the error suggests close names), before its
  handler runs; and every tool refuses an argument it does not take (input
  schemas are strict, listed with `additionalProperties: false`):
  an empty answer would read as "no spending".
- **Server instructions** (`src/server/instructions.ts`): a short text the client
  gets on connecting, with the conventions below that no single description can
  carry. It says how the tools work, never what to do with money, and stays under
  1,600 characters, since every chat pays for it.
- **An outdated server says so.** When the program files changed after the
  server started (an update, a rebuild), every answer carries a second text
  item beginning `server_notice:`; the JSON in the first item is unchanged. An
  MCP client can keep the old process for days, with nothing else to show it.
- **An older copy stops when a newer one upgrades the database.** Two copies can
  run in one client (an extension and a settings-file entry). Before each call
  the server compares the database's schema version with the newest it knows; a
  newer one makes the call an error that says so, and nothing is read or written.
- **A server that cannot start still answers.** A mistake in `settings.json`, a
  data folder that cannot be written, a drive that is not connected, a damaged or
  newer database: the tools are listed, each call is an error with the reason
  (the user's home folder shown as `%USERPROFILE%` or `~`) and tries again, so it works once the
  problem is fixed. Run in a terminal, the server prints the reason and exits.
- **Money is integer cents** in every input and output field named `*_cents`.
  Tools additionally return a `*_display` string (e.g. `"$1,204.55"`) for
  convenience, but the model should compute from cents.
- **Dates are `YYYY-MM-DD`.** Any tool taking a range accepts `from` / `to`,
  both inclusive, both optional (open-ended if omitted). Either may be a whole
  month (`2026-11`) or year (`2026`): `from` takes its first day, `to` its last
  (`2028-02` ends on the 29th), and answers that echo the period show the dates
  used. Single dates (`as_of`, `as_of_date`) take only `YYYY-MM-DD`.
- **Outgoing money is negative, incoming is positive.** Always.
- Every tool is **read-only except** `ingest_statement`, `set_category_rule`,
  `remove_category_rule`, `recategorize`, `upsert_account_facts`,
  `record_income_slip`, `remove_income_slip`, and `remove_stored_data`. Those
  eight are the only writers of stored data. `export_transactions` changes no
  stored data but writes a new file, so it is not marked read-only either.
- Tool descriptions must state what the tool returns, **not** what the user
  should do with it.
- **Transfers are excluded from spending by default.** Every aggregate tool
  (`get_spending_summary`, `get_cash_flow`, `get_recurring_charges`,
  `find_anomalies`) ignores rows with `is_transfer = 1` unless called with
  `include_transfers: true`; `list_potential_deductions` always ignores them.
  `query_transactions` returns them, marked. See doc 03 §"Transfers".
- **Sensitive categories are redacted by default.** Any tool that returns a
  `merchant` or `raw_description` accepts `include_sensitive_detail` (bool,
  default `false`). When false, rows in a sensitive category (doc 06 §3.1)
  come back with `merchant` and `raw_description` set to `null`, `category`
  set to the parent (`"Health"`), and `redacted: true`. Text filters
  (`merchant_contains`) never match a redacted row, so a filter cannot be used
  to probe for a pharmacy or clinic name. When the `redact_merchants` setting
  is on, every row has `merchant` and `raw_description` set to `null` and
  text filters match nothing; non-sensitive rows keep their own category, so
  category-level analysis still works.
- **Any aggregate that includes a batch with `balance_reconciles = false`**
  returns a non-null `coverage_warning` naming the batch and its period. The
  same field also names months in the range with no ingested statement for an
  account (`get_coverage_gaps`), so a total over a range with a missing month
  is never presented as complete. It also names consecutive statements of one
  account whose balances do not chain (`balance_breaks`: the later opening
  balance differs from the earlier closing balance, so transactions between
  them are missing or a file is another account), when the days between them
  fall in the range. When no stored statement (of the filtered accounts)
  covers any day of the range, `no_coverage` comes first: an empty result or a
  zero total there is unknown, not zero. Before any statement is ingested, its
  message says so and points at `list_pending_statements`. In `missing_months`, consecutive
  months are one `"YYYY-MM..YYYY-MM"` run (`get_coverage_gaps` lists each).
  `uncovered_days` names stretches of more than a week with no statement in a
  month one does touch (a card cycle ending on the 10th): such a month is not
  missing, but its total is not complete. Between two statements only a balance
  that does not settle it counts (unknown, or zero on both sides).
  `failed_rows` names batches stored with rows that could not be read: such a
  batch can reconcile over the rows it kept, yet totals lack the failed ones:
  `{ codes: ["no_coverage"|"unreconciled_batches"|"failed_rows"|"missing_months"|"partial_months"|"balance_breaks"|"balances_left_out"], message, batches: [...], failed_rows: [{ batch_id, account_id, rows_failed }], missing_months: [{ account_id, months }], uncovered_days: [{ account_id, days: [{ from, to }] }], balance_breaks: [...] }`.
  Which data each tool checks: tools that sum transactions check their range
  (and account filter); `get_registered_room` and `get_resp_status` check every
  account, since a chequing row naming the plan counts as a contribution and a
  missed one makes room read too high — the window runs from the tax year (or
  an older room figure) to the last closed month, as this month's statement
  cannot exist yet; `get_balance_history` and `get_net_worth` name only the
  batches whose balances they show (`unreconciled_batches` only), and
  `get_net_worth` gives `no_coverage` when no account has a recent balance;
  `get_recurring_charges` gives `no_coverage` when no transaction is stored.
  `test/coverage-warning-sweep.test.ts` lists every tool as checked or exempt.

- **Input limits.** Ids are at most 100 characters, id and category lists at
  most 200 items, category names 60 characters, `merchant_contains` and rule
  patterns 200 (the longest a stored description can be). An oversized request
  gets a validation error; nothing is stored.

## Tool naming discipline

Tools are named `verb_noun`. No tool is named `advise_*`, `suggest_*`,
`recommend_*`, or `should_i_*`. If a proposed tool name contains those words,
the tool is doing the model's job — split it into the data retrieval it would
have needed.

---

## A. Ingestion

### `list_pending_statements`
Lists files in the configured inbox directory that have not yet been ingested.

**Input:** `limit` (default 100, max 1000)

**Returns:**
```json
{
  "pending": [
    { "path": "inbox/td-visa-2026-11.pdf",
      "detected_bank": "TD",
      "detected_type": "credit_card_pdf",
      "detection_confidence": 0.94,
      "size_bytes": 184203,
      "too_large": false }
  ],
  "inbox_folder": "%USERPROFILE%\\Documents\\finance-ca-docs\\inbox",
  "inbox_problem": null,
  "pending_total": 1, "truncated": false,
  "already_ingested_count": 37,
  "other_files": ["inbox/notes.docx"],
  "other_files_count": 1, "walk_stopped_early": false
}
```

Statement file types (`.csv .ofx .qfx .qbo .pdf .txt`) are listed with their
detected bank and type. Pictures (`.png .jpg .jpeg .webp .gif .bmp .tif .tiff
.heic .heif`) are listed with `needs_reading: true`: the assistant reads them
and passes the figures to `ingest_statement` as `transcription`; `all_pending`
reports them as `needs_reading` instead of trying them. Other files are counted in `other_files_count` and the first 20 named in
`other_files`, never opened. Links are not followed, folders more
than 5 levels deep are not walked, and the walk stops after 10,000 files
(`walk_stopped_early`).

`inbox_folder` is where the user puts downloaded files, so "where do my CSV
files go?" has an answer. The home folder is written `%USERPROFILE%` (Windows) or
`~`, since its name is usually the user's. Starting on a new data folder makes
the inbox; one missing beside an existing database is reported, not remade.

`storage_warning` (also in `list_accounts`) is present when the database folder is
inside a sync service's folder (OneDrive, Dropbox, iCloud, Google Drive, Box), which
can damage the database and puts every transaction in the cloud.

`inbox_problem` says why an empty list may not mean "nothing new": the folder
does not exist (a mistyped `--home`), or `inbox_dir` is outside
`statements_dir`, where `ingest_statement` refuses files. A file that could not
be opened (locked by another program) is listed with `unreadable: true`.

A file over 50 MiB is listed with `too_large: true` and not read (nor hashed);
`ingest_statement` refuses it. Real statement exports are kilobytes.

### `ingest_statement`
Parses one statement file (or several, with `paths`) and stores its transactions. Idempotent: re-ingesting
the same file is a no-op based on content hash.

**Input:**
| Field | Type | Req | Notes |
|---|---|---|---|
| `path` | string | one of | Path within the configured statements directory. Paths outside it are rejected. |
| `paths` | string[] | one of | Instead of `path`: 1–25 files, stored in order through the same steps. Returns `{ counts, results }`, one result per file with its `path`; a file that cannot be read (missing, outside the statements directory, too large) is `status: "error"` with a `message`, and the others still run. The fields below are for one file and are refused with `paths`. |
| `all_pending` | boolean | one of | Default false. Instead of `path` or `paths`: every statement file waiting in the inbox (as `list_pending_statements` finds them), in folder and name order. Returns a summary, not one result per file: `files_done`, `files_left`, `next_cursor`, `counts` by status, `accounts` (per account: files stored, first and last date, transactions inserted), `statements_not_adding_up`, `uncategorized_count`, `needs_attention` (every file stored with a failed reconciliation or unread lines, and every file that stored nothing, with its status and message; the first 40, `needs_attention_total` counts all) and `balance_breaks` for the accounts touched, found once all files are in. It stops starting new files after about 40 seconds; while `next_cursor` is not null, call again with it. The one-file fields below are refused with it. |
| `cursor` | string | no | With `all_pending` only: the `next_cursor` of the call before. Files at or before it in walk order are skipped. |
| `bank` | enum | no | `TD`\|`RBC`\|`BMO`\|`Scotiabank`\|`CIBC`\|`Tangerine`\|`Other`. Auto-detected if omitted. |
| `format` | enum | no | `chequing_csv`\|`chequing_pdf`\|`credit_card_csv`\|`credit_card_pdf`\|`ofx`. Auto-detected if omitted. |
| `account_id` | string | no | Links to an existing account; created if new. |
| `replace_batch_id` | string | no | Required to proceed after a `period_overlap` result. Deletes that batch and all its transactions, then ingests this file, in one SQLite transaction. A file whose dates do not overlap that batch is refused (not a replacement; nothing changes). |
| `allow_matching_account` | boolean | no | Default false. After a `matches_other_account` result, when the user confirms the file is a different account: store it anyway. |
| `transcription` | object | one of | Instead of `path`: one statement the assistant read from pictures (a photo, a screenshot, a scanned PDF with no text), since the server has no OCR. `kind` (`chequing`\|`savings`\|`credit_card`), `bank` (optional), `account_last4` (optional, 4 digits), `period` {`from`, `to`}, `opening_balance_cents`, `closing_balance_cents`, `rows` [{`date`, `posted_date` (optional), `description`, `amount_cents`}], all signed (money out, and a card balance owed, negative), and `pages`: the picture files read, in page order, left out when the pictures were shown in the conversation. Stored only when opening + rows = closing to the cent and every row falls in the period (a card: up to 31 days before it); otherwise an error says by how much it is off and nothing is stored. A card reading with most rows positive and a positive closing balance is refused too: every sign reversed still adds up. A page that carries text, or is not a picture or PDF, is refused (pass it as `path`). Goes with `account_id`, `replace_batch_id` and `allow_matching_account`; not with `path`, `paths`, `all_pending`, `bank` or `format`. The batch carries the warning `transcribed_from_image` and parser `transcribed-image`; each page counts as ingested (`batch_pages`), and with no pages the figures themselves are the content hash. See doc 04 §3.3. |
| `document` | object | one of | Instead of `path`: a receipt or bill the assistant read (a picture, a PDF, the conversation). `kind` (`receipt`\|`bill`), `date`, `payee` (a label; long numbers masked), `amount_cents` (total paid or due, positive), `due_date?` (bill only, not before `date`), `category?` (an existing category; default: the payee's, as for a transaction), `pages?` (the files read; each then counts as ingested). A date after today and an unknown category are refused. The same kind, date, payee and amount again is the same document (updated, not added). Returns `stored`, `document` (with `document_id`) and `paid_by`: the first money-out row of the same amount from 2 days before its date to 10 days after it (after the due date, for a bill), or null. Receipts count in `list_potential_deductions`, bills in `get_bills`; `remove_stored_data` `document_id` removes one. |
| `payer` | string | no | With `path`, after a `tax_document` result for a T4: the employer as a label. Stores the figures read from the file as `record_income_slip` does, and the file counts as ingested. |
| `person` | string | no | With `payer`, in a household with two earners: "me", "spouse". |

**T4 slips and notices of assessment** (doc 04 §3.4). A PDF whose text is a T4 or a notice of assessment returns
`tax_document` with `reading` and stores nothing: `document`, `tax_year`, `figures` (T4: the `record_income_slip`
fields found; notice: `rrsp_deduction_limit_cents`, `unused_rrsp_contributions_cents`,
`available_contribution_room_cents`, `fhsa_participation_room_cents` when printed), `other_boxes` (T4 boxes 20,
44, 46, 52), `limit_year` (notice: the year its limit is for), `not_found` and `problem` (boxes that disagree,
deductions over box 14, or a limit minus unused contributions that is not the available room). Only figures are
returned: the name, address and SIN on the page never leave the server. A second call stores them: with `payer`
for a T4; with `account_id`, an existing RRSP account, for a notice, whose deduction limit becomes that account's
`cra_reported_room_cents` as of January 1 of `limit_year` (`source` `document`). A `problem`, or box 14, box 22 or
the year not found, refuses the store, and the error says to read the document with the user and use
`record_income_slip` or `upsert_account_facts` with `source_file`.

**Pictures.** A picture `path` (`.png .jpg .jpeg .gif .webp`, up to 3.5 MB) returns `needs_reading` with
`picture_attached: true` and the picture itself as an image in the result, so a client that cannot open files
(Claude Desktop) can still read it. Other picture types, and larger files, return `needs_reading` with a message to
attach it to the chat. With `paths`, pictures are not attached.

**Other PDFs.** A PDF with text that no statement format fits confidently (below 0.6), with no `bank` or
`format` given, is likely not a statement: a bill, a receipt, a T5. It returns `needs_reading` with `text`
(its lines, long numbers masked to the last 4, at most 200 lines or 12,000 characters, `text_truncated`), and
any weak `candidates`. The message says where each kind goes: `document`, `record_income_slip`, or
`transcription` for a statement from another bank. With `paths` and `all_pending`, the text and candidates are
left out and the message says to call with that file as `path`.

`status` ∈ `ok` | `already_ingested` (same content hash; nothing written) |
`tax_document` | `needs_reading` | `already_stored` (a file stored before as a T4, notice or receipt) |
`period_overlap` (nothing written; see below) | `matches_other_account`
(nothing written; see below) | `account_unclear` (nothing written; see below) |
`needs_bank` (detection confidence < 0.6; nothing written, call again with
`bank` and `format`). With `paths` or `all_pending`, also `error`.

**Period overlap.** The rules differ by whether the file states its own period:

- **Statement files** (PDF, and any format with a printed statement period):
  any overlap with an existing batch for the same account returns
  `status: "period_overlap"` with `overlapping_batch_ids`. Nothing is written
  until the call is repeated with `replace_batch_id`.
- **Date-range exports** (CSV and OFX downloads, where the period is derived
  from the rows; doc 04 §3.1): in the overlapping date range, the new file's
  rows are compared with the stored rows by natural key. If they match exactly,
  the overlapping rows are skipped, the rest are inserted, and the response
  carries a `period_overlap_deduplicated` warning. If they differ, the result
  is `period_overlap` as above. That can also mean the file is a different
  account whose export carries no account number (two TD chequing CSVs both
  become `td-chequing`): then call again with `account_id` set to a new id, not
  `replace_batch_id`, which would delete the other account's batch.
  `candidate_accounts` names accounts entered by hand the file may be for.
- **Back-to-back exports.** A card download is cut by posting date but lists
  the purchase date, so consecutive files share a few dates and no
  transactions. When the file's opening balance is exactly the stored batch's
  closing balance (or the reverse), both reconcile, and they share at most 10
  days, the file continues the batch: every row is stored, with a
  `continues_stored_statement` warning. At a zero balance, which proves less,
  any same-day same-amount row in both keeps the refusal. The balance also
  settles rows that look the same in both files: the same coffee bought twice
  on the day the files were cut is two purchases when the later file opens on
  the earlier one's closing balance, and one when it opens on the balance
  before it.
- **Files cut mid-day.** A card downloaded part-way through its cycle and again
  later differs on the days near the cut, so whole days never match. The
  running balance then decides (`src/ingest/align.ts`): where the file passes
  through a stored file's opening or closing balance with exactly its rows
  between, those rows are already stored and are skipped (the
  `period_overlap_deduplicated` warning says the balance was used). Every
  overlapped batch must be settled this way, by one reading only, with the
  leftover rows at most 10 days from the cut. Anything less is refused as
  `period_overlap`: a description the bank reworded, a zero balance with
  look-alikes left over, or identical same-day purchases split by the cut.
- **Replacing a batch another file overlaps.** Rows the later file skipped
  because the replaced batch held them are kept, under the later file (doc 03).

**No readable row.** A file where every row failed is refused with an error
(the count and the first reasons, quoted field text withheld) and nothing is
stored, so its hash is not recorded and the same file can be ingested again
once it is readable. A statement with no transactions and no failed rows is
stored: it still covers its period.

**Rows dated after today.** A statement holds no future transactions, so a
row dated more than one day after today (local date; one day for a bank a time
zone ahead) means a misread date. The file is refused with the count, the
first such date and its line, and nothing is stored: kept, the row would
stretch the period over months that have not happened and hide their gaps.

**Same account in another format.** A CSV with no account number and an OFX
with the last 4 digits of the same account become two accounts, and their
natural keys differ (descriptions are printed differently), so every row would
count twice. Before writing, the file's new rows are compared with every other
account's stored rows by sign, amount and date (within 3 days). If at least 3
rows and at least half match one account, the result is
`status: "matches_other_account"` with `other_account_id`, `compared_rows`
and `matching_rows`, and nothing is written. Transfers between the user's own
accounts have opposite signs and never match. `allow_matching_account: true`
stores the file anyway.

**A file that prints its account number** goes to the stored account of the same
bank, kind and last 4 digits, whatever that account's id is ("heloc", "joint").
An OFX file may name no bank; then `bank`, or the account given, says which it
is, and later files of that account follow it. The same digits on the other kind
of deposit account (a credit union may number chequing and savings alike) are
asked about: `account_unclear`.

**An account entered by hand.** When the file would open a new account and one
created with `upsert_account_facts` at the same bank (any bank, when the file
names none), of the same kind, has no
statement yet, the two may be the same money, stated and then printed. If the
last 4 digits agree the file goes to that account. If either has none, the
result is `status: "account_unclear"` with `candidate_accounts` and
`new_account_id`: call again with `account_id` set to one of them. Banks export
chequing and savings in one layout, so either kind of account takes such a
file. Two more warnings: `account_number_differs` (the file's last 4 digits are
not the account's: a replaced card, or another account) and
`rows_after_closed_date`.

**Returns:**
```json
{
  "batch_id": "b_01HX…",
  "status": "ok",
  "account_id": "td-visa-4417",
  "period": { "from": "2026-11-01", "to": "2026-11-30" },
  "period_source": "statement",
  "transactions_parsed": 84,
  "transactions_inserted": 84,
  "transactions_skipped_duplicate": 0,
  "opening_balance_cents": -213455,
  "closing_balance_cents": -189022,
  "balance_reconciles": true,
  "uncategorized_count": 6,
  "transfers_paired": 1,
  "transfers_ambiguous": 0,
  "warnings": []
}
```

> **`balance_reconciles` is the single most important field in this response.**
> It asserts `opening + sum(transactions) == closing`. If false, the parse is
> untrustworthy and the model must say so rather than reporting totals.
> It is `null` when the format carries no opening balance (OFX, and the
> RBC/Scotiabank/BMO/CIBC CSVs): the check is not possible, a
> `reconciliation_not_possible` warning says so, and the batch is **not**
> flagged. With a closing balance (OFX), a missed or duplicated row still shows
> as a `balance_break` once the statement before it is stored: the opening
> balance is worked out as closing less the file's rows. Without one it would go
> undetected.

### `get_ingest_report`
Full detail for a past batch, including the rows that failed to parse:
`rows_failed` counts them all; `failed_rows` keeps the first 100, each line
shortened to 200 characters, and `failed_rows_truncated` says when more
failed. Descriptions longer than 200 characters are shortened at ingest
(warning `description_truncated`), so a hostile file cannot inflate every
query result.

**Input:** `batch_id` (string), `include_sensitive_detail?`

A failed row was never categorized, so its line and each of its fields are
categorized when the report is read: a line that matches a sensitive (health)
category has `raw: null, redacted: true` unless `include_sensitive_detail` is
true, and with `redact_merchants` on every failed line's text is withheld.
Line numbers and reasons are always shown.

### `remove_stored_data`
Undoes an ingest or an account entered by mistake: a file that is someone
else's, or went into the wrong account.

**Input:** exactly one of `batch_id` (one statement), `document_id` (one receipt
or bill: returns `document`; its files count as waiting again) and `account_id` (the
account with everything stored for it); `dry_run` (default true: only returns
what would go)

**Returns:** `dry_run`, `removed`, `account_id`, `statements`,
`transactions_removed`, `transactions_kept` (rows another stored statement of
the account also holds, which stay under it), `stated_balances_removed`,
`facts_removed`, `beneficiaries_removed`, `account_removed`.

The database is left as if the file had never been ingested: transfer pairs,
categories and recurring charges are worked out again
(`test/remove-stored-data.test.ts`). Files on disk are never touched, so a
removed statement is listed as pending again. An account that was closed or
paid off is not a mistake: its `closed_date` fact keeps the history.

---

## B. Accounts & balances

### `list_accounts`
**Input:** `include_statements?` (default false: adds each ingested statement
of every account: `batch_id`, `source_path`, `period`, `transactions`,
`rows_failed`, `balance_reconciles`)

**Returns:**
```json
{
  "accounts": [
    { "account_id": "td-chequing-0012",
      "institution": "TD",
      "kind": "chequing",
      "nickname": "Main chequing",
      "currency": "CAD",
      "latest_balance_cents": 482310,
      "latest_balance_date": "2026-11-30",
      "statements_ingested": 14,
      "coverage": { "from": "2025-10-01", "to": "2026-11-30" },
      "opened_date": null, "closed_date": null,
      "facts": [ { "key": "rate_percent", "value": 4.9, "as_of_date": "2026-03-01", "staleness_days": 284 } ] }
  ]
}
```

`facts` are those stored with `upsert_account_facts` other than the balance and
dates, which have their own fields. `nothing_stored` appears only before the
first statement is ingested (a new data folder): an empty list then means
nothing is loaded yet, and it names `list_pending_statements` as the next step.

`kind` ∈ `chequing` | `savings` | `credit_card` | `line_of_credit` | `mortgage` |
`loan` (car, personal, student) | `rrsp` | `tfsa` | `resp` | `fhsa` | `non_registered` | `other`

### `get_balance_history`
**Input:** `account_id`, `from?`, `to?`
**Returns:** `{ account_id, balances: [{ date, balance_cents, balance_display, source }], coverage_warning }`, oldest
first. `source` is `statement` (a closing balance printed on a statement),
`statement_month_end` (a month end inside a statement whose balances reconcile:
its closing balance minus every amount dated after that day), or `user_stated`
(`upsert_account_facts`). A multi-month export therefore gives one point per
month, not one per file.

### `get_coverage_gaps`
Reports months with no ingested statement per account. Prevents the model from
reporting a misleadingly low "annual total" when three months are missing.

**Input:** `from`, `to`, `account_ids?` (omit for all accounts), `by_year` (default false). A month
after the current one has not happened, so it is never missing, here or in a
`coverage_warning`; nor is one before the account's `opened_date` or after its
`closed_date`, when those facts are on file.

**Returns:** `gaps` (each with `missing_months` and `uncovered_days`, the latter
as in `coverage_warning`), and `balance_breaks`: consecutive, non-overlapping batches
of one account where the later opening balance differs from the earlier
closing balance. Both months can be "covered" while transactions between the
files are missing; a batch whose first day lies inside another batch is not
compared (it was deduplicated against it). `ingest_statement` adds a
`balance_break` warning when the new file breaks with a neighbour.

`months_by_year` (only with `by_year: true`): per account and calendar year, twelve characters from January: `x` a statement covers some of the month, `.` the month is missing, `-` outside the account's records (before the first statement or after the last when no range is given, before `opened_date`, after `closed_date`, or after today). Years of statements read at a glance, without one row per month.

`possible_continuations`: pairs of accounts that look like one account under two ids, such as a card replaced with a new number: same institution and kind, the later account's first statement starts within 45 days after the earlier one's last, and opens on exactly the balance it closed on (not zero). Each has `earlier_account_id`, `later_account_id`, `earlier_last_statement_to`, `later_first_statement_from`, `balance_cents`. An earlier account with a `closed_date` on file is not listed: until it has one, its last balance still counts in net worth.

`accounts_not_on_file`: card payments, transfers, investments, loan and
mortgage payments of the 12 months to `to` (default today) with no matching row
in another stored account, grouped by wording: `kind` (`card_payment` |
`transfer` | `investment` | `loan` | `mortgage`), `description`,
`money_out_cents`, `money_in_cents`, `txn_count`, `first_date`, `last_date`.
Purchases on a card that is not stored are in no spending total, and a loan
that is not stored is in no net worth. E-transfers are left out (usually
another person), as are transfers naming an account that is on file.
`possible_accounts` lists the stored accounts the other side may already be;
empty means none is stored. Loans and investments: those of that kind, since a
payment line that names no account cannot say which one it went to, less any
whose own payments print its last 4 digits. A card payment leaving a bank
account: the stored cards of the bank it names (`TFR-TO C/C`: the payer's own;
`CIBC CPD`; `AMEX`, stored under institution `Other`) with no statement for that
day. A payment a card received: the stored chequing, savings and line of credit
accounts with no statement for that day.
```json
{ "gaps": [ { "account_id": "td-visa-4417", "missing_months": ["2026-03","2026-04"] } ],
  "balance_breaks": [ { "account_id": "td-chequing", "earlier_batch_id": "b_…", "later_batch_id": "b_…",
    "between": { "from": "2026-11-20", "to": "2026-12-03" }, "earlier_closing_cents": 90000,
    "later_opening_cents": 87500, "difference_cents": -2500 } ] }
```

---

## C. Transactions & spending

### `query_transactions`
The general-purpose retrieval tool.

**Input:**
| Field | Type | Notes |
|---|---|---|
| `from`, `to` | date | inclusive |
| `account_ids` | string[] | omit for all |
| `categories` | string[] | omit for all |
| `merchant_contains` | string | substring of the normalized merchant or of the bank description, ignoring case and accents; with 6 or more letters and digits, punctuation and spaces too ("mcdonalds" finds McDonald's, "home depot" finds HOMEDEPOT). Rules (`set_category_rule`) do not ignore those |
| `min_amount_cents`, `max_amount_cents` | int | on absolute value |
| `direction` | `in`\|`out`\|`both` | default `both` |
| `include_transfers` | bool | default `true` here (rows carry `is_transfer`); `false` in aggregates |
| `include_sensitive_detail` | bool | default `false`; see Conventions |
| `limit` | int | default 100, max 1000 |
| `order_by` | `date`\|`amount` | default `date` desc |
| `cursor` | string | `next_cursor` of the previous page; same filters and `order_by` |

**Returns:** `{ transactions: [...], total_matching: n, returned: m, truncated: bool, next_cursor: string|null, rows_not_searched?: { count, reason }, coverage_warning }`

`truncated` means more rows follow this page; `next_cursor` fetches them. The
cursor holds the sort key of the last row returned (keyset paging, not an
offset), so a statement ingested between pages neither repeats nor skips rows.
`total_matching` counts every page.

`rows_not_searched` appears when `merchant_contains` skipped redacted rows
(health categories, or every row under `redact_merchants`) and counts them
over the other filters only, never the search text, so it cannot probe for a
merchant. Without it "0 matches" would read as "no such purchases".

Each transaction:
```json
{ "id": "t_…", "account_id": "td-visa-4417", "date": "2026-11-14",
  "posted_date": "2026-11-16", "amount_cents": -8930,
  "raw_description": "LONGO'S #27 BRAMPTON ON",
  "merchant": "Longo's", "category": "Groceries",
  "user_rule_id": "r_0007", "is_recurring": true }
```

To keep a page small, these are in a row only when they apply: `posted_date`
(when not the same day as `date`), `user_rule_id` (the rule added with
`set_category_rule` that filed it), `is_recurring`, `is_transfer`,
`transfer_pair_id` and `redacted`. `category: null` always shows: no rule
filed the row.

> `truncated: true` obliges the model to say the list is partial rather than
> summing it as if complete.

### `export_transactions`
Writes the transactions a filter selects to a new CSV file, for a spreadsheet,
instead of paging them through the chat.

**Input:** the filters of `query_transactions`: `from`, `to`, `account_ids`,
`categories`, `merchant_contains`, `min_amount_cents`, `max_amount_cents`,
`direction` (default `both`), `include_transfers` (default `true`),
`include_sensitive_detail` (default `false`).

**Returns:**
```json
{ "file": "%USERPROFILE%\\finance\\exports\\transactions-2026-12-14.csv", "rows": 1842,
  "coverage_warning": null, "first_date": "2026-01-02", "last_date": "2026-12-09",
  "columns": ["date", "posted_date", "account_id", "amount", "merchant", "category",
              "parent_category", "description", "is_transfer", "redacted", "transaction_id"],
  "redacted_rows": 14 }
```
The file goes in `exports/` in the data folder, oldest row first, UTF-8 with a
byte order mark and CRLF line ends (what Excel needs). `amount` is dollars with
two decimals, money out negative, written from integer cents. A new file each
time (`transactions-<date>-2.csv` and on): an earlier one may be open. No match
writes nothing (`file: null`). Over 200,000 rows is refused: narrow the range.

Health rows have `merchant` and `description` blank and `category` at the
parent, `redacted: yes`, unless `include_sensitive_detail`; `redact_merchants`
blanks every row the same way. `merchant_contains` matches as in
`query_transactions` (`rows_not_searched` too). A text cell starting with
`=`, `+`, `-`, `@`, a tab or a carriage return gets a leading apostrophe:
statement text is not trusted, and a spreadsheet would run it as a formula.

### `get_spending_summary`
Pre-aggregated totals. Use this instead of pulling thousands of rows.

**Input:** `from`, `to`, `group_by` ∈ `month` | `quarter` | `year` | `category` |
`merchant` | `account` | `month_category` | `year_category` (quarters are
labelled `2026-Q1`, as in `get_cash_flow`; period groupings list in date order); `categories?`, `account_ids?`,
`merchant_contains?` (one merchant's total, such as "how much at Costco"; matched
as in `query_transactions`, and `rows_not_searched` likewise counts the redacted
rows it skipped, over this call's direction and transfer filters),
`direction?` (default `out`), `include_transfers?` (default `false`),
`include_sensitive_detail?` (default `false`; affects `group_by: merchant`,
where sensitive rows are grouped under their parent category name instead),
`limit?` (default 200, or 75 for `merchant`; max 2000: the largest groups are listed, month groupings
in month order, and the rest summed in `other`, so `grand_total_cents` still
covers everything)

**Returns:**
```json
{
  "group_by": "month_category",
  "rows": [ { "month": "2026-11", "category": "Dining", "total_cents": -61240, "txn_count": 23 } ],
  "rows_total": 1, "truncated": false, "other": null,
  "grand_total_cents": -1842300,
  "refunds_not_counted": { "total_cents": 21500, "txn_count": 3 },
  "transfers_excluded": {
    "total_cents": -310000, "txn_count": 5,
    "other_side_not_stored": {
      "money_out_cents": -145000, "money_in_cents": 0, "txn_count": 3,
      "e_transfers": { "money_out_cents": -125000, "money_in_cents": 0, "txn_count": 2 }
    }
  },
  "coverage_warning": null
}
```
`refunds_not_counted` is the money in, under the same filters, that gives back
spending (`get_cash_flow`'s `refunds_cents`): a money-out total is before it.
`null` for the other directions. `categories: ["Uncategorized"]` matches the
rows no rule has categorized.

`transfers_excluded` is what the total left out (`null` with
`include_transfers`). `other_side_not_stored` is the part with no matching row
in another stored account: an e-transfer to a person, a loan payment, a move to
an account not on file. It may be spending that no category shows.

### `get_recurring_charges`
Detects subscriptions and recurring bills by clustering same-merchant,
similar-amount, regular-interval transactions.

**Input:** `lookback_months` (default 12), `min_occurrences` (default 3),
`direction` ∈ `out` (default) | `in`, `include_transfers?`,
`include_sensitive_detail?`. The lookback window ends at the latest transaction
on file, not today. `out` looks at money-out rows only; `in` at money-in rows
only, finding pay, benefits and pensions ("when is my next pay?"), with
positive `typical_amount_cents` and `annualized_cost_cents` (the yearly amount
received).

**Returns:**
```json
{
  "recurring": [
    { "merchant": "Netflix", "category": "Subscriptions",
      "cadence": "monthly", "occurrences": 12,
      "typical_amount_cents": -2099,
      "first_seen": "2025-12-03", "last_seen": "2026-11-03",
      "amount_changes": [ { "date": "2026-06-03", "from_cents": -1899, "to_cents": -2099 } ],
      "amount_varies": false, "appears_active": true,
      "days_since_last_seen": 12, "next_expected_date": "2026-12-03",
      "annualized_cost_cents": -25188 }
  ]
}
```

`appears_active` is `false` when the expected next occurrence is more than
1.5 cadences overdue, measured to the last date the account has data for
(returned as `days_since_last_seen`); `annualized_cost_cents` and `next_expected_date` are then `null`.
`next_expected_date` is `last_seen` plus one interval: 7 or 14 days; for
semi-monthly the usual day in the other half of the month (pay on the 15th and
the last day; 15 days on until both halves have a charge); for monthly and rarer the same day of the month as most of the
charges (one on the 31st is next due Apr 30, then May 31). An estimate: banks
move charges around weekends and holidays. Cadence ranges in days: weekly 6–8,
biweekly 13–16, monthly 27–33, bimonthly 57–65, quarterly 85–95, semi_annual
175–190, annual 355–375; at least two thirds of intervals must fit (a single
missed charge counts as fitting). `semi_monthly` (24 a year) is told from
biweekly (26) by an average interval of 14.6 days or more. An interval with a
missing statement inside it fits any cadence it is a whole multiple of, and
never sets the cadence. `cadences_outside_window` lists the intervals the
window is too short to show: by default `semi_annual` and `annual`.
Amounts within 3% are the same price; different prices on the same day, at
least `min_occurrences` times, are separate charges.

`amount_varies` marks a bill with a different amount each time (electricity),
found by its dates alone: four or more charges, monthly or rarer, every interval
fitting its range widened by 3 days each way. The typical amount is then the
median, the yearly cost the average; `find_anomalies` still compares such a bill
with its category. Similar amounts that make up less than half of a merchant's
charge days can line up by chance (a tank of gas), so they count only at one
exact price (2 cents either way, in two thirds of them) or, from four charges
on, on one day of the month. `later_charges` (`txn_count`, `last_date`,
`last_amount_cents`) is set when a series has ended yet its merchant charged
again outside it, as instalments do when they restart at a new price.
`later_charges`, `amount_changes` and `redacted` are left out when there is
nothing to say.

The detected set (default parameters)
is stored after every write and drives `is_recurring` on transactions.

### `find_anomalies`
Purely statistical, no judgement. Flags transactions that are unusual against
the user's own history.

**Input:** `from`, `to`, `sensitivity` ∈ `low`|`medium`|`high`, `limit` (default 100, max 500), `include_transfers` (default `false`), `include_sensitive_detail` (default `false`)

**Returns:** `{ total_flagged, returned, truncated, anomalies: [...] }`, newest first, each transaction with a `reason` (and `z_score`, `category_median_cents` and `redacted` where they apply),
where `reason` ∈ `amount_outlier_for_category` | `new_merchant_large_amount` |
`possible_duplicate_charge` | `recurring_amount_jump`, plus a `detail` object
(percentile and cutoff, duplicate-of id, or the price change). Thresholds by
`sensitivity` (low / medium / high): robust z (on the logarithm of the amount,
since spending is skewed) ≥ 5 / 3.5 / 2.5, and a new
merchant above the 99th / 95th / 90th percentile of earlier charges (bills at a
set price left out once 5 others exist: one mortgage payment a month would hide
every large purchase). A
statistic needs at least 5 past rows. A charge below the user's median charge,
or one in a recurring series, is never a category outlier. Duplicates: same
account, bank text and amount within one day, unless that charge is a habit
(seen on 5 or more days and not a recurring bill).

### `get_cash_flow`
**Input:** `from`, `to`, `granularity` ∈ `month`|`quarter`|`year`, `account_ids?` (omit for all accounts), `include_transfers` (default `false`)
**Returns:** per period `{ inflow_cents, refunds_cents, outflow_cents, net_cents, savings_rate }`
where `savings_rate` is `net / inflow` — a computed ratio, not an opinion.
Money in that gives back money spent is `refunds_cents`, not inflow: deposits in
a spending category (a store return), in Income Tax, and in Refunds (card
rewards). `net = inflow + refunds + outflow`. A category the user made outside
Income counts as spending once any money has gone out under it; one that only
ever received money is income. Uncategorized deposits stay in inflow, and
`inflow_without_category_cents` is their total: income, or someone paying the
user back. The exception is money in on a credit card not worded as a payment:
with no category it is a return or chargeback, so a refund (here, in
`refunds_not_counted` and in `get_income_and_tax_summary`).
`transfers_excluded` covers the whole range, as in `get_spending_summary`.

---

## D. Categorization

### `list_categories`
Returns the category tree with transaction counts and `user_rules_count`. The
flags `is_discretionary`, `is_transfer` and `is_sensitive`, and `cra_line`, are
given only where they apply. With `include_rules`, `user_rules` lists the rules
added with `set_category_rule` (`rule_id`, `match_type`, `pattern`,
`category`, `added`); a few hundred of them outweigh the rest of the answer
many times over. A rule's pattern is usually a merchant name, so for a
sensitive category it is `null` with `pattern_redacted: true` unless
`include_sensitive_detail` (default `false`) is set; under `redact_merchants`
every pattern is.

**Input:** `include_rules?` (default `false`), `include_sensitive_detail?`

### `get_uncategorized`
**Input:** `limit?`
Returns transactions with no category, grouped by normalized merchant so the
model can propose rules in bulk rather than one at a time.
Each group: `merchant`, `txn_count`, `total_cents`, `first_date`, `last_date`,
`sample_descriptions` (up to three), `redacted`. With the `redact_merchants`
setting on, `merchant` is `null`, `sample_descriptions` is empty and `redacted`
is `true`; counts and totals remain.

### `set_category_rule`
**Input:**
| Field | Type | Notes |
|---|---|---|
| `match_type` | `merchant_exact`\|`merchant_contains`\|`description_regex`\|`transaction_id` | `transaction_id`: one transaction only, winning over every other rule; a second one for the same transaction replaces the first |
| `pattern` | string | for `transaction_id`: an `id` from `query_transactions`, which must be stored. For `description_regex`: case-insensitive, run on V8's linear-time engine so no pattern can hang the server; backreferences and lookaround are refused |
| `category` | string | must exist, or `create_category: true` |
| `create_category` | bool | default `false` |
| `parent` | string | parent when creating a category; omit for a new top-level one |
| `rules` | object[] | instead of the five fields above: 1–50 rules, each with its own `match_type`, `pattern`, `category`, `create_category`, `parent` |
| `apply_to_existing` | bool | default `true` |
| `include_sensitive_detail` | bool | default `false`; un-redacts the preview |

**Returns:** `{ rule_id, transactions_affected, preview: [...] }`

With `rules`, every rule is checked before any is stored: one refused rule
(named as `rules[i]`) stores none, and the same `match_type` and `pattern` twice
is refused. A rule may use a category an earlier rule in the list creates. They
are stored together and applied once. Returns `{ rules: [{ rule_id, match_type,
pattern, category, transactions_filed, ... }], transactions_affected, preview }`,
with each rule's `replaced_rule_for`, `similar_existing_categories` and
no-match `note` as for one rule; `transactions_filed` (rows that rule now files)
is left out without `apply_to_existing`.

A rule with the same `match_type` and `pattern` as an earlier one replaces it
(`replaced_rule_for` names the category it filed under). Kept, the earlier one
would never apply, and would come back once the new one is removed.

A new category whose name equals an existing one but for case or spacing
(`groceries`, `Groceries `) is refused: it would split one kind of spending
across two names. A merely similar name (`Grocery`) is created, and the answer
lists `similar_existing_categories`. Without `create_category`, the error for an
unknown name lists the existing ones.

A rule that matches no stored transaction is kept for later statements, with a
`note` saying so and `similar_merchants`: at most 5 stored names that differ from
the pattern only in spacing or punctuation. Rows whose text is hidden are neither
searched nor named.

### `remove_category_rule`
Removes a rule added with `set_category_rule`; `list_categories` with
`include_rules` lists them with their `rule_id`. Built-in default rules cannot be removed (a user rule
overrides them). Without it a mistaken rule (say `.` filed under Transfers,
which drops every row from spending) could not be undone.

**Input:** `rule_id`, `apply_to_existing` (default `true`: re-categorize every
stored transaction without the rule), `include_sensitive_detail` (default
`false`; un-redacts the preview).

**Returns:** `{ rule_id, removed, applied, transactions_affected, transactions_that_would_change, preview: [...] }`

Here and in `set_category_rule`, a category the user made that no transaction,
rule, sub-category or `sensitive_categories` entry uses any more is deleted, and
`unused_categories_removed` names it: a misspelt one does not stay in the list.

### `recategorize`
Re-runs the full rule set. **Input:** `dry_run` (default `true`), `rename_category?` (`{ from, to }`), `include_sensitive_detail` (default `false`; un-redacts the preview).
A dry run returns the diff without writing.

`rename_category` renames a category the user made, with its place, flags,
transactions, rules and sub-categories; when `to` exists, `from` is merged into
it and the rows take on its flags (a transfer category takes them out of
spending). `renamed_category` gives `merged_into_existing`, `transactions` and
`rules`. Built-in categories keep their names, and one named in
`sensitive_categories` has to be changed there first.

---

## E. Bills & mortgage

### `get_mortgage_summary`
Reads stored mortgage facts (entered via `upsert_account_facts`, not parsed).

**Input:** `account_id?` (needed only when there is more than one mortgage, or
for a loan or a line of credit).

A `line_of_credit` account (a HELOC) is charged interest once a month on the
balance on file. With no `payment_cents` on file its payment is that interest
alone, so there is no payoff date; `project_mortgage` then answers "what if I pay
this much a month".

A `loan` account (car, personal) is reported the same way when `account_id`
names it; it is taken to compound monthly. With no balance or amount borrowed on
file, the amount borrowed is worked out from `payment_cents`, `rate_percent`,
`payment_frequency`, `term_start_date` and its length (`amortization_months`, or
`term_end_date`): `balance_source` is `computed_from_payment_rate_and_length`
and a note says what makes it wrong. It is never added to `get_net_worth`, which
counts recorded balances only.

**Returns:**
```json
{
  "account_id": "td-mortgage",
  "kind": "mortgage",
  "lender": "TD",
  "original_principal_cents": 62000000,
  "current_balance_cents": -48213400,
  "balance_as_of": "2026-11-30",
  "scheduled_balance_today_cents": -48040100,
  "rate_percent": 4.89,
  "rate_type": "fixed",
  "compounding": "semi_annual",
  "payment_cents": -289400,
  "payment_frequency": "biweekly",
  "next_payment_interest_cents": 89100,
  "next_payment_principal_cents": 200300,
  "term_end_date": "2028-07-01",
  "amortization_months_remaining": 241,
  "prepayment_privilege_percent": 15,
  "prepayment_privilege_annual_cents": 9300000
}
```

`scheduled_balance_today_cents` is the balance on file less the payments
scheduled since, assuming each was made: arithmetic, not a lender's figure.
`amortization_months_remaining`, `interest_to_term_end_cents` and
`total_interest_remaining_cents` likewise count from the last payment scheduled
up to today, however old the balance on file is. A note says when the stored
term has ended.

### `project_mortgage`
Deterministic amortization math. No recommendation.

**Input:** `account_id?` (needed only with several mortgages, or for a loan or a line of credit), `extra_monthly_cents?`,
`payment_cents?` (another regular payment in place of the one on file),
`lump_sum_cents?`, `lump_sum_date?`, `rate_at_renewal_percent?` (model
supplies scenarios to compare), `amortization_months_at_renewal?` (the length
chosen at renewal), `schedule?` ∈ `none`|`yearly`|`full`
(default `yearly`). Also returns `prepayment_privilege_annual_cents` and
`lump_sum_exceeds_annual_privilege`.

**Returns:** `{ balance_at_term_end_cents, total_interest_to_term_cents,
months_saved_vs_baseline, interest_saved_vs_baseline_cents, schedule: [...] }`

The schedule starts at the balance on file (`inputs.balance_as_of`). Everything
counted is counted from today (`counted_from`), as in `get_mortgage_summary`:
`months_to_payoff`, `payments`, `total_interest_to_term_cents` and
`total_interest_cents` leave out the payments already due, and
`extra_monthly_cents` goes only on payments after today.

A renewal (mortgages only, and only with `term_end_date` on file; refused
otherwise) sets a new payment, `payment_after_renewal_cents`. At a
`rate_at_renewal_percent`, baseline and scenario both spread the balance over
what is left of the current amortization. `amortization_months_at_renewal` spreads
the scenario's over that length instead, at the current rate if none is given.
`payment_cents` applies from today until a renewal sets a new payment.

A `lump_sum_date` before the balance the projection starts from is refused.
The scenario reports `lump_sum_applied_cents`: capped at the balance, `0` when
the date falls after payoff. Under negative amortization (the payment no
longer covers interest) the term-end figures are still given, but
`total_interest_cents` and `interest_saved_vs_baseline_cents` are `null`: the
loan never ends. `schedule: "full"` lists at most 520 payments per projection,
with `schedule_rows_total` and `schedule_truncated`.

### `get_bills`
Recurring non-subscription obligations detected from transactions or entered
manually: utilities, property tax, insurance, phone.

`bills_on_file` lists the bills stored with `ingest_statement` `document` dated in the range (default: the last
366 days): `document_id`, `payee` (null when redacted), `category`, `bill_date`, `due_date`, `amount_cents`,
`paid_by` (the payment found, or null).

**Input:** `bill_id?`, `from?`, `to?`. Without `bill_id`, returns every bill
with its latest amount; with it, the full amount history so the model can spot
increases. (One tool with a filter rather than a list/history pair; see "Tool
count discipline".) Bills are money-out rows in Mortgage/Rent, Property Tax,
Utilities, Home Insurance, Auto Insurance, Insurance, Loan Payment and Childcare, and in any
sub-category the user added under Housing, grouped by payee;
`categories_counted` lists them. When a bill's latest payment belongs to a
`get_recurring_charges` series, the bill carries its `recurring_id`, `cadence`
and `next_expected_date` (null once the series is no longer active); otherwise
all three are null.
Manual bill entry is not in v1.

---

## F. Canadian registered accounts & tax

All tools in this section read from the **versioned rules data** described in
doc 05 and return the limit year they used, so stale data is visible.

### `get_registered_room`
**Input:** `account_type` ∈ `rrsp`|`tfsa`|`fhsa`, `tax_year`, `person?`

Room belongs to a person, not to an account. One person's plans of a kind share
one CRA figure (the newest). When two people's are on file, each account carries a
`person` fact (a label: "me", "spouse") and the call must give `person`: without
it the call is refused, naming the accounts. Only that person's figure and
contributions count. A "TFSA contribution" line on a chequing account is the
person's whose account it is; from an account with no `person` it is not
subtracted but totalled in `contributions_of_unknown_person_cents`, with a note.
Two CRA figures with no `person` on either account give no room at all
(`requires_user_input` asks whose they are): picking one would be a guess. A
spousal RRSP uses the contributor's room, so its `person` is the contributor.

**Returns:**
```json
{
  "account_type": "tfsa",
  "tax_year": 2026,
  "rules_data_version": "2026.1",
  "rules_data_status": "verified",
  "rules_data_retrieved_on": "2026-01-15",
  "annual_limit_cents": null,
  "cumulative_room_cents": null,
  "contributions_ytd_cents": 420000,
  "withdrawals_ytd_cents": 0,
  "room_basis": null,
  "staleness_days": null,
  "room_remaining_cents": null,
  "requires_user_input": ["cra_reported_room_cents"],
  "note": "Authoritative room is the figure on the user's CRA Notice of Assessment or My Account. This tool reports contributions it can see and arithmetic against a user-supplied starting room; it does not reconstruct room from scratch."
}
```

The example above is the state before the user has supplied a CRA figure, so
the room fields are `null`. Once `cra_reported_room_cents` is stored, the
response fills them in and carries
`"room_basis": { "cra_figure_cents": …, "as_of_date": "YYYY-MM-DD" }` and
`staleness_days` (days since that `as_of_date`). The four `rules_data_*`
fields are present in every response from this section, as doc 05 §1 requires.

Also returned: `observed` (each contribution/withdrawal seen, from the
registered account's own statements or from another account's description
naming the plan; a pair seen from both sides counts once), `over_contributed`,
`recontribution` (TFSA: `{ amount_cents, available_on }`, the January 1 after
a withdrawal) and `notes`. RRSP contributions up to the data file's
`prior_year_contribution_deadline` (CRA's published date) carry `attributable_to_years`. TFSA and FHSA figures
are room on January 1 of the as_of year and are walked forward year by year;
RRSP room is only computed for the year of the CRA figure.

CRA builds a year's RRSP limit from the year before, so every contribution seen
in the year is subtracted, whenever the figure was looked up. The exception is
one made by the prior-year deadline and before the figure's date, which the
prior return may already reflect: it is reported as
`early_year_contributions_not_subtracted_cents`. An FHSA excess reduces the next
year's room, and with `fhsa_lifetime_contributions_cents` on file room never
exceeds `lifetime_room_remaining_cents`. A payment on an RRSP loan is not a
contribution.

> **Design decision:** the server never *guesses* contribution room. Room
> depends on lifetime history the server cannot see. It asks for the CRA figure
> once (`upsert_account_facts`), then does arithmetic from there. Guessing
> room is how a tool gets someone an over-contribution penalty.

### `get_resp_status`
**Input:** `beneficiary_id?`, `tax_year?`

**Returns:** per beneficiary — contributions to date, lifetime contribution
limit, CESG received to date, CESG lifetime maximum, current-year grant room,
and `carry_forward_grant_room_cents`. Plus `contribution_for_max_grant_this_year_cents`:
the arithmetic answer to "what do I need to put in to capture the full match",
which is a calculation, not advice. It is the smallest amount whose exact
basic-grant share reaches this year's maximum, less contributions already
seen this year. A family plan's contributions are never split between
beneficiaries: they are reported under `family_plans` as unallocated.
When the statement figures are from an earlier year,
`cesg_expected_since_facts_cents` is the basic grant on contributions seen since
then in years before `tax_year`; it is taken off the grant room and the lifetime
remaining, so last year's grant is not offered again.
At the conditional ages (16–17) eligibility needs
`cesg_age_16_17_condition_met`; the additional income-tested grant needs
`family_net_income_cents` on the RESP account.

### `estimate_tax`
**Input:** `tax_year`, `province` (default from config), `employment_income_cents`,
`other_income_cents?`, `rrsp_deduction_cents?`, `other_deductions_cents?` (pension plan
contributions and union dues, T4 boxes 20 and 44: lines 20700 and 21200, off income like the
RRSP deduction), `cpp_contributions_cents?`,
`cpp2_contributions_cents?`, `ei_premiums_cents?` (T4 boxes 16, 16A and 18),
`additional_credit_amounts_cents?` (base amounts of other non-refundable
credits). Out-of-scope inputs (`capital_gains_cents`, `dividend_income_cents`,
`self_employment_income_cents`, `foreign_income_cents`,
`pension_income_cents`) are accepted, excluded, and listed in `unsupported`

**Returns:** federal and provincial tax, combined marginal and average rate,
and `marginal_savings_per_1000_rrsp_cents`. The RRSP deduction cannot take
taxable income below zero: `rrsp_deduction_applied_cents` and
`rrsp_deduction_unused_cents` (CRA carries the rest forward) say how it split.
A `province` that is not one of the 13 codes is refused. `province_source` ∈
`argument` | `extension_setting` | `settings_file` | `default`; with `default`
(nothing set it, so Ontario), `province_note` says it was assumed and how to set
it. `get_resp_status` carries the same two fields for its provincial programs.

CPP and EI lower an employee's tax: base CPP and EI are credits, enhanced CPP
and CPP2 are deductions (`cpp_ei_credit_base_cents`, `cpp_deduction_cents`).
Without them `cpp_ei_counted` is `false` and `requires_user_input` says the
estimate is too high. Amounts beyond the year's maximum (two employers) count
as neither and are returned as `cpp_ei_over_maximum_cents`.

Flagged in the response: `"estimate_only": true` plus the bracket data version.

### `list_potential_deductions`
Returns **categories of spending the user actually has** that commonly map to
Canadian deductions or credits — childcare, medical, moving, union dues, home
office, donations, tuition — with the user's own totals attached and a pointer
to the relevant CRA line number.

Each item also has `receipt_count` and `receipts_total_cents`: receipts stored
with `ingest_statement` `document` dated in the year in its categories. An item
with receipts and no transactions is listed too. **Input:** `tax_year?`,
`include_receipts` (default false: then each item lists `receipts`, each with
`document_id`, `date`, `payee`, `category`, `amount_cents` and `paid_by`, the
payment found or null, and the response adds `other_receipts`: the year's receipts in any
other category, so every receipt can be found), `include_sensitive_detail` (default false: a health
receipt's `payee` is null and its category is the group's).

It returns *data and line numbers*, not "you should claim this." Eligibility
is a question for the model and ultimately for an accountant.

Medical covers the whole Health group, including rows filed under Health itself
or a sub-category the user added (counted, but its name is not listed). Claims a
benefits insurer pays into the account are filed under Health, so the total is
net of them, as CRA counts it.

`uncategorized` is the year's money out with no category (`total_cents`,
`txn_count`): a cheque to a daycare is in there, not in the list.

**Input:** `tax_year?` (defaults to the previous calendar year). Transfers are
always excluded.

---

### `get_income_and_tax_summary`
One calendar year of income and tax, from recorded slips and stored statements.

**Input:** `tax_year?` (default the current year; a year not started is
refused), `include_sensitive_detail?`

**Returns:**
- `slips` and `slip_totals` (`null` when none is recorded; with two people's
  slips also `slip_totals_by_person`, which is what `estimate_tax` needs): gross employment
  income, income tax, CPP (both parts), EI and PPIP deducted, and what is left.
- `received`: deposits by kind — `pay` (after deductions), `benefits`,
  `other_income`, `interest`, `income_of_no_stated_type` (filed under the parent
  Income, with bank wording that does not say pay or benefits; when it does, the
  row counts there) — each with its total and payers (at most 25; `payers_not_listed`
  counts the rest). `received_total_cents` is their sum. Deposited pay and gross
  pay are the same money and are never added.
- `not_income`: `refunds_and_rewards`, `purchase_refunds_cents`,
  `deposits_with_no_category`, `transfers_in_cents`.
- `taxes`, as positive amounts: `income_tax_deducted_from_pay_cents` (`null`, not
  zero, without a slip), `income_tax_paid_to_cra_cents`,
  `income_tax_refunded_cents`, `income_tax_net_cents` (deducted + paid −
  refunded in the calendar year; `null` without a slip), `property_tax_cents`.
  Dates are when money moved: a refund is usually for the year before.
- `worded_as_another_category`: rows whose bank wording says tax (CRA, TAX
  REFUND) or rewards but which are filed elsewhere. They count where they are
  filed, since a user rule wins; this names them so the rule can be corrected.
- `requires_user_input`: no slip for the year; more payer names than slips; a
  pay stub older than the last pay deposit.

Sales tax is not on a bank statement and is not reported.

## G. Facts the server cannot parse

### `record_income_slip`
The figures of one T4, or the year-to-date figures of one pay stub. A bank
statement shows pay after deductions, so these can only come from the user.

**Input:** `tax_year`, `payer` (a label), `person?` (a label, in a household with
two earners), `kind` ∈ `t4`|`pay_stub`,
`as_of_date` (pay stub only, required: the pay date), `employment_income_cents`
(box 14), `income_tax_deducted_cents` (box 22), `cpp_cents?` (16, or QPP 17),
`cpp2_cents?` (16A, or 17A), `ei_cents?` (18), `ppip_cents?` (55), `rpp_cents?`
(20, pension plan contributions), `union_dues_cents?` (44). Box numbers
are from CRA guide RC4120 (retrieved 2026-12-12). Box 22 leaves out Quebec
provincial tax, which is on the RL-1 slip and is not covered. `source_file?`:
the inbox file the figures were read from (a photo of the slip); it then counts
as ingested, and `remove_income_slip` makes it wait again.

**Returns:** `recorded` and `replaced` (the earlier figures, or `null`).
One record per payer, tax year and person, case ignored. When the same payer is
also recorded with no person, or for one while this has none,
`same_payer_also_recorded` lists it: the same slip twice would count twice. A T4 replaces a pay stub; a pay
stub is refused over a T4 or a later pay stub. Deductions above the income are
refused. A long number in `payer` is masked; there is no field for a SIN.

### `remove_income_slip`
**Input:** `tax_year`, `payer`, `person?`
**Returns:** `removed` (the figures, or `null`) and `remaining_payers`.

### `upsert_account_facts`
The escape hatch for everything not in a statement: mortgage terms, CRA-reported
contribution room, RESP beneficiaries and their birth years, account nicknames,
property assessed value.

**Input:** `account_id`, `facts` (object; `null` deletes a key), `source` ∈
`user_stated`|`document`, `as_of_date?` (default today), `create_account?`
(`institution`, `kind`, `mask?` — last 4 digits only), `nickname?`, `source_file?` (the inbox
file the figures were read from, such as a photo of a notice of assessment; it then counts as ingested),
`beneficiaries?` (RESP only: `label`, `birth_year`, statement figures,
`cesg_age_16_17_condition_met`; `beneficiary_id` to update, `remove`).
Without `beneficiary_id`, `label` + `birth_year` name the beneficiary: an
existing one with both is updated (or removed), otherwise one is added, so
repeating a call never duplicates. `create_account` on an existing account is
refused when the kind differs, except chequing ↔ savings, which it changes: a
savings export looks like a chequing one. Every write tool is safe to retry
(`test/idempotency.test.ts`).
Fact keys are a closed registry (`src/facts/keys.ts`) with a type and the
account kinds each applies to; an unknown key is rejected.

`balance_cents` is the latest balance stated. Each stated date is kept for
`get_balance_history`, so an older figure never replaces a newer one. `null`
removes the stated balance for `as_of_date` (needed only when several were
stated), from net worth too. `closed_date` (today or earlier, not before the
last stored transaction) takes the account out of net worth from that day; the
`property_assessed_value_cents` of a paid-off mortgage still counts.
**Returns:** the stored record plus `fields_updated`.

Stored with `source` and `as_of_date` so the model can tell the user when a
number is getting stale.

---

## H. Net worth

### `get_net_worth`
**Input:** `as_of?` (today or earlier; a later date is refused, since
balances are recorded figures and a later total would be a projection),
`history_from?` (YYYY-MM or a date: also returns `history`, the total at each
month end from that month to `as_of`, and at `as_of`, at most 120 points. Each
point lists `accounts_counted`, and `accounts_changed` is true when they differ
from the point before, since a jump may be an account joining the total or
dropping out of it rather than money gained or lost)
**Returns:** assets and liabilities by account, total, and
`excluded_accounts` — accounts closed by `as_of`, or with no recent balance,
each with its `reason`. Recent is 62 days before `as_of` for chequing, savings,
cards and lines of credit, which have a statement a month, and 400 for
mortgages, loans, investments and other accounts, whose balance may come once a
year. `coverage_warning` (`balances_left_out`) names the accounts left out, and
says the total is too high when one of them is money owed: a property counts
however old its value is, so a mortgage must not drop out unnoticed.
Balances come from statements and from `balance_cents` stated with
`upsert_account_facts`; `property_assessed_value_cents` counts as an asset.
`accounts_not_on_file` (as in `get_coverage_gaps`, to `as_of`) names loans,
mortgages, cards and investments paid but not stored, so not in the total.

---

## Prompts

Each plugin skill (`plugin/skills/<name>/SKILL.md`) is also an MCP prompt of the same name, for clients
without the plugin (Claude Desktop shows them in a chat's + menu). Title: the skill's heading;
description: its frontmatter `description`. A skill whose text uses `$ARGUMENTS` takes one optional argument,
`details` (at most 200 characters, described per skill in `src/server/prompts.ts`: a month, a year, a scenario),
which replaces it, or "(none given)"; the others take none. The text is the
skill's body, sent as one user message. The build copies the skills to `dist/skills/`
(`scripts/copy-rules-data.mjs`); from source they are read from `plugin/skills/`. The Claude Code plugin sets
`CANADIAN_FINANCE_PROMPTS=off`: it has the same workflows as skills, and Claude Code would list each twice.

## Tool count discipline

v1 has **30 tools** (sections A–H above). The ceiling is **30**: beyond
roughly that, tool selection accuracy degrades and descriptions start competing
with each other. Prefer one tool with a good filter set over five narrow tools.
Any new tool that would push the count past 30 must replace or merge an
existing one.
