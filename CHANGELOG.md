# Changelog

All notable changes. Versions follow [Semantic Versioning](https://semver.org/):
a parser layout fix is a patch, a new tool or parser a minor, a changed tool
contract a major. Parser output changes also bump that parser's `version`.

## [0.1.0] — 2026-12-18

Released on GitHub with the extension for Windows and macOS, each built and tested on its own system by `.github/workflows/release.yml`; not yet on npm.

First public version. Local only: no network access at runtime.

### Tools (30)
- Ingestion: `list_pending_statements`, `ingest_statement`, `get_ingest_report`, `remove_stored_data`
- Accounts: `list_accounts`, `get_balance_history`, `get_coverage_gaps`
- Spending: `query_transactions`, `export_transactions`, `get_spending_summary`, `get_recurring_charges`, `find_anomalies`, `get_cash_flow`
- Categories: `list_categories`, `get_uncategorized`, `set_category_rule`, `remove_category_rule`, `recategorize`
- Home: `get_mortgage_summary`, `project_mortgage`, `get_bills`
- Registered accounts and tax: `get_registered_room`, `get_resp_status`, `estimate_tax`, `list_potential_deductions`, `get_income_and_tax_summary`
- Facts: `upsert_account_facts`, `record_income_slip`, `remove_income_slip`
- Overview: `get_net_worth`

### Statement formats
- TD chequing CSV, TD Visa CSV, TD Visa PDF; the two CSVs are told apart by their balance column.
  Back-to-back card files that share a few dates are both stored in full; a card downloaded
  mid-cycle and again later is matched by its running balance, so nothing is counted twice
- RBC, Scotiabank, BMO, CIBC chequing and card CSV; Tangerine chequing CSV (also read for
  savings exports, as chequing)
- Generic OFX / QFX (any institution, any account kind)
- CSV files in UTF-8 (with or without a byte-order mark), UTF-16 (with one) or Windows-1252 read the same
- Semicolon- and tab-separated exports (French-locale Excel)
- Exports re-saved in Excel: ISO, year-first, two-digit-year, dashed, named-month and long English/French
  dates; rows of empty cells
- Blank rows no longer stop a file being recognized; a TD card export with ISO dates is no longer
  mistaken for a CIBC card export
- A category filter naming a sensitive sub-category needs include_sensitive_detail
- Health spending is one row in get_spending_summary, not one unexplained "Health" row per hidden sub-category;
  list_potential_deductions counts all of Health as medical
- Reference codes that change on every payment are no longer part of the payee, so a monthly mortgage
  payment is found as recurring and as one bill
- find_anomalies no longer flags everyday small purchases, two branches of a chain, or a recurring charge at its usual price
- A large first purchase is flagged even when a mortgage payment is larger
- Categories: Condo Fees, Fitness, Personal Care and Pets added; daycare, donations, tuition, union dues,
  moving, condo fees, card interest and fees, federal deposit codes and insurer claims recognized.
  An animal hospital is no longer a health expense
- list_potential_deductions covers tuition, union dues, home office and moving, and reports the year's
  money out with no category
- Built-in category rules apply in the same order in an upgraded database as in a new one
- A return or chargeback on a card from a shop with no category is a refund, not income; get_cash_flow
  gives the part of inflow with no category
- OFX: a missing row shows as a balance break once the statement before it is stored, and a balance dated
  after the export ends is stored under its own date instead of as the closing balance
- upsert_account_facts can turn an imported chequing account into savings
- get_mortgage_summary and project_mortgage take a line of credit (HELOC): the monthly interest, and how long a fixed
  payment takes to clear it. The summary splits the next payment into interest and principal
- project_mortgage: amortization_months_at_renewal (a fresh 25 years) and payment_cents (another regular payment);
  a renewal scenario with no term_end_date on file is refused instead of ignored
- Smaller answers: list_categories lists your rules only with include_rules, get_spending_summary lists 75 merchants by
  default, and rows leave out fields that do not apply (is_transfer, transfer_pair_id, redacted…). query_transactions
  gives user_rule_id in place of category_source
- Claude Desktop extension: `npm run build:extension` makes an installable `.mcpb` file with the server and its
  dependencies. PDF statements can be read inside a desktop app's own Node, where pdfjs takes itself to be in a browser
- Two people in one household: a person fact on each registered account, and person on get_registered_room and
  record_income_slip. One CRA figure used to be taken for everyone's, with both people's contributions taken off it,
  and two slips from one employer replaced each other. Two CRA figures with no person give no room
- Tool descriptions a third shorter; upsert_account_facts lists the values each fact takes and that money owed is negative
- A file with an account number goes to the stored account with those last 4 digits even when you named it yourself;
  the second month used to open a second account. An OFX file that names no bank uses the bank you give, or asks
  before opening an account beside one you typed in
- The server sends short instructions on connecting: cents and signs, which tool gives totals, what a
  coverage_warning and a null mean
- recategorize can rename or merge a category you made (rename_category); a rule for the same merchant replaces the
  earlier one; a category nothing uses any more is removed with its last rule
- annualized_cost_cents is null for a recurring charge that has ended
- get_resp_status takes the grant on contributions seen since an older statement off the grant room and the lifetime
  remaining (cesg_expected_since_facts_cents); from January it used to offer last year's grant again
- Rules data for 2025 (limits, brackets, credits, CPP and EI, RESP income bands), so tax, deduction and room questions
  about 2025 are answered; the 2026 estimate is checked against an example CRA publishes
- get_net_worth keeps a mortgage, loan or investment balance for 400 days instead of 62 (the home stayed in the total
  after its mortgage dropped out), and coverage_warning says when money owed is left out (balances_left_out)
- project_mortgage applies extra monthly payments after today only, not from the date of the balance on file, which
  overstated the months and interest saved; its months and interest count from today (counted_from)
- get_mortgage_summary: months and interest remaining count from today, not from the date of the balance on file
- set_category_rule lists the existing categories when the name is not one of them, and says when a rule matches no stored
  transaction, with stored names that differ only in spacing or punctuation
- ingest_statement says what to do with a picture, another bank's export or a path outside the statements folder
- Rent, hydro, utilities and "... LOAN" lines are categorized without a rule
- get_recurring_charges finds regular bills whose amount changes (electricity, gas: amount_varies), no longer reports
  chance look-alikes at shops visited often, and says when a merchant kept charging after a series ended (later_charges)
- query_transactions: merchant_contains ignores punctuation and spaces ("mcdonalds" found nothing before)
- get_income_and_tax_summary counts pay and benefits filed under Income itself as pay and benefits
- "UBER CANADA/UBEREATS" is Uber Eats (Delivery), not a ride
- Shop names of purchases filed under Health itself, or under a sub-category added to it, are hidden like those of its
  four built-in sub-categories (they were shown)
- Built-in Insurance and Loan Payment categories (under Financial, counted in get_bills) with rules for common wording; a
  category of the same name you had made keeps its transactions and rules and becomes the built-in one
- Car and personal loans in get_mortgage_summary and project_mortgage (account_id names the loan), with today's balance
  worked out from the payment, rate, length and start date when nothing else is known
- A server still running the version from before an update says so beside every answer (server_notice)
- list_pending_statements names the files it does not read (other_files)
- accounts_not_on_file: possible_accounts for card payments of other banks and for payments a card received; a loan paid
  under its own number is no longer suggested for another loan's payments
- Shops whose name says what they sell (pizza, supermarket, car wash, parking) are categorized without a rule each, as are
  TD's wording for pay, mutual fund purchases and fees; an ATM fee is a bank fee, not a cash withdrawal
- set_category_rule can file a single transaction (match_type transaction_id): one e-transfer as rent, one gift at a grocer
- Setup: a leading ~ in --home, CANADIAN_FINANCE_HOME and the settings paths means the home folder, and an unexpanded
  %VARIABLE% is refused (both created a stray folder); settings.json may be saved with a byte order mark or as UTF-16;
  an unknown sensitive_categories name lists the valid ones; the data-folder error names the right variable
- list_pending_statements says when the inbox does not exist or is outside statements_dir (inbox_problem), and one locked
  file no longer fails the whole list
- The category filter "Uncategorized" matches uncategorized transactions (it returned nothing); merchant_contains ignores
  accents (Vidéotron) and also searches the bank description
- get_spending_summary reports refunds_not_counted beside a money-out total; get_bills includes sub-categories added
  under Housing and lists categories_counted
- Transfers: several equal moves between the same two accounts pair; an e-transfer no longer blocks the pair of a TD
  internal transfer. An existing database is paired again on its first start
- coverage_warning and get_coverage_gaps name days no statement covers in a month one only touches (a card cycle that
  ends mid-month), so a partial month is not presented as a whole one
- get_recurring_charges: twice a month, every two months and every six months; a charge is no longer missed, or given the
  wrong interval, because a statement in between is missing; two charges of one company on the same day both count; the
  intervals the lookback window is too short to show (yearly, by default) are named
- project_mortgage: renewing an accelerated mortgage no longer raises the payment at an unchanged rate; a loan never paid
  off has no total interest. get_mortgage_summary gives scheduled_balance_today_cents and says when the term on file is over
- RRSP room takes off every contribution made this year, even when the CRA figure was looked up after it; an FHSA
  over-contribution and the lifetime limit reduce later room; RRSP loan payments are not contributions
- get_resp_status no longer offers a grant already received this year
- estimate_tax counts CPP, CPP2 and EI paid, and says the estimate is too high without them
- get_net_worth lists a property value dated after as_of as excluded; a paid-off mortgage no longer makes the current one ambiguous
- get_spending_summary and get_cash_flow say how much of the excluded transfers went where no stored account shows it
  (e-transfers to people, loans, accounts not on file)
- get_net_worth and get_coverage_gaps list accounts_not_on_file: loans, mortgages, cards and investments paid but not stored
- Replacing a statement no longer loses the transactions a later overlapping file had skipped as already stored, nor
  those only the replaced file held
- The same purchase made twice on the day two back-to-back files were cut is no longer counted once: the balances decide
- `loan` account kind (schema version 8) for car, personal and student loans; balances owed must be negative
- `closed_date` fact; removing a stated balance removes it from net worth too; an older stated balance no longer
  replaces the current one; list_accounts returns the stored facts and, on request, every statement
- A statement for an account already entered by hand goes to that account, or asks, instead of opening a second one
- About 90 more Canadian chains recognized; rules written against their old names keep working
- Months that have not happened are no longer reported as missing; get_net_worth refuses a future as_of
- A replacement statement whose dates do not overlap the batch it replaces is refused
- A new category name holding an account number is refused
- A statement period stated as ending after today is cut at today, with a warning
- Migration 6 masks account numbers already stored in typed text and statement paths
- Account numbers typed into nicknames, text facts, beneficiary labels and rule patterns are masked to the last 4 digits; account ids holding one are refused
- Creating a category that differs from an existing one only by case or spacing is refused
- New tool `remove_category_rule`; `list_categories` lists your rules
- A database held by another process past the wait explains itself instead of "database is locked"
- query_transactions pages with `cursor` / `next_cursor`
- get_net_worth and get_recurring_charges flag answers built from no data (`no_coverage`)
- RESP: an Additional CESG figure above the total CESG is refused
- estimate_tax refuses unknown province codes and reports applied/unused RRSP deduction
- project_mortgage: lump sums before the projection refused, `lump_sum_applied_cents`, term-end figures kept under negative amortization, full schedule capped
- coverage_warning names statements stored with unreadable rows (`failed_rows`)
- A statement with rows dated after today is refused (a misread date) instead of stretching coverage into the future
- Account facts dated in the future, future birth years and future opened dates are refused
- Money facts other than contribution room and balance refuse negative values; a refused call no longer leaves a new account behind
- Scanned and password-protected PDFs are refused with what they are and what to download instead
- list_pending_statements reads only statement file types and lists at most `limit` files
- Read-only, full-disk and unopenable-path failures are explained in plain words; a read-only database also names its -wal and -shm files, which SQLite gives the same permissions
- `list_pending_statements` says which folder downloaded files go in, and a new data folder gets its
  `statements/inbox` on first start
- A damaged database file stops startup with a plain message and recovery steps, not a stack trace
- When the server cannot open its data (a settings mistake, a drive that is not connected, a damaged database), it
  stays connected, answers with the reason, and works once that is fixed, without a restart
- A copy of the server still running after a newer one upgraded the database stops reading and writing it, and says so
- Project page: links to other sites open in a new tab.
- Photos, screenshots and scanned statements: the assistant reads the picture and passes the figures to `ingest_statement` as `transcription`; stored only when opening + every row = closing to the cent and every row falls in the period, otherwise refused with the difference. A card reading with every sign reversed is refused. Several pages make one statement; each page is recorded (`batch_pages`, schema migration 13) so it leaves the inbox list. `list_pending_statements` lists pictures with `needs_reading`, and `all_pending` reports them instead of trying them. Warning `transcribed_from_image`.
- T4 slips and notices of assessment (PROVISIONAL readers, doc 04 §3.4): a PDF of either returns `tax_document` with the box figures and nothing else from the page; a second call stores them, with `payer` as a T4 slip or with an RRSP `account_id` as its `cra_reported_room_cents` for the year the limit is for. Boxes that disagree, or a notice whose limit minus unused contributions is not the available room, are refused. A picture path returns `needs_reading` with the picture as image content. `record_income_slip` and `upsert_account_facts` take `source_file`; a file stored that way leaves the inbox list (`already_stored`). A SIN written with dashes is masked to its last 4 digits.
- Receipts and bills: `ingest_statement` `document` (schema migration 14). `list_potential_deductions` adds `receipt_count` and `receipts_total_cents` per item, and with `include_receipts` lists them, plus the year's other receipts in `other_receipts` (health payees hidden unless `include_sensitive_detail`); `get_bills` adds `bills_on_file` with `paid_by`; `remove_stored_data` takes `document_id`.
- Inbox folder setting (extension and plugin; `CANADIAN_FINANCE_INBOX`; its description names the folder used when it is blank; a chosen inbox that does not exist yet is made on first start): downloads are read from a folder the user picks while the database and exports stay in the data folder. Paths are shown from that folder's parent.
- Skill `year-review`: a year against the one before, from cash flow by year and quarter, spending by year and category, top merchants, recurring costs and net worth.
- T4 boxes 20 (pension plan contributions) and 44 (union dues): stored on slips (`rpp_cents`, `union_dues_cents`, schema migration 15), read from a T4 PDF, totalled by `get_income_and_tax_summary`, and taken off income by `estimate_tax` `other_deductions_cents`.
- The twelve plugin skills are also served as MCP prompts, so Claude Desktop with the extension lists them in a chat's + menu. One source: `plugin/skills`, copied to `dist/skills` by the build. The Claude Code plugin turns them off (`CANADIAN_FINANCE_PROMPTS=off`), having them as skills.
- A PDF with text that no statement format fits (a bill, a receipt, a T5) returns `needs_reading` with its text, long numbers masked, instead of "no parser recognises this file": Claude Desktop cannot open inbox files, so such documents could not be stored before.
- The folder made in Documents is now `finance-ca-docs` (it was `finance-ca`, the same name as the app's own folder). A folder already in use under the old name is not moved: move it, or choose it as the Data folder.
- The project page and README invite contributions: adding or checking a bank, reporting a misread layout.
- PDF statements from any bank: a general reader (`general-chequing-pdf`, `general-credit-card-pdf`) reads a PDF no dedicated parser knows and keeps it only when opening + every row = closing, to the cent; otherwise nothing is stored and the message gives the figures. Warning `general_pdf_reader`.
- `ingest_statement` `all_pending`: every file waiting in the inbox in one call, answered with a summary (per account, the files needing a decision, the balance breaks left), a time budget and a cursor.
- `get_coverage_gaps` `by_year` (`months_by_year`: twelve characters per account and year) and `possible_continuations` (an account that seems to carry on under a new id, such as a replaced card).
- Disclaimer: provided as is, without warranty, used at your own risk, not advice, no liability; in the README (a notice at the top and a "Disclaimer" section in place of "Not financial advice"), the project page footer, the extension description and the plugin description.
- Project page and README: "From your phone", using the plugin from the Claude phone app through Claude Code's Remote Control, with the server and files still on the computer.
- Project page: "Why not just attach statements to a chat?", comparing that with the folder row by row (setup, formats, arithmetic, checks, memory, what goes to the cloud), and what the folder does not protect.
- Project page: a "How it works" section explaining MCP (a question, the tool call, the server counting, the answer) and all 30 tools in seven groups, the 9 that write marked. `test/docs-page.test.ts` keeps that list equal to the server's.
- Four more plugin skills: `getting-started` (first setup and the facts no statement holds), `mortgage-check` (summary and what-if scenarios; a renewal rate only as the user gives it), `registered-room` (RRSP, TFSA, FHSA room from CRA figures, RESP grants) and `records-check` (gaps, unreconciled statements, accounts not on file, files waiting).
- Statements go in `inbox/` at the top of the folder (`Documents/finance-ca/inbox`), not `statements/inbox/`: `statements_dir` and `inbox_dir` both default to `./inbox`. A folder set up with `statements/inbox/` keeps it until an `inbox` folder is made beside it. `exports/` is beside the inbox, so exported spreadsheets are never listed as statements.
- Documents means the user folder's own Documents (`C:\Users\<you>\Documents`, `~/Documents`), even where OneDrive's folder backup has moved File Explorer's Documents into OneDrive. The server no longer reads the registry for it, and starts no other program.
- With no data folder chosen, statements and exports go in Documents/finance-ca and the database in a local folder no sync service touches (it was the current folder). On Windows that is `%USERPROFILE%\.finance-ca`, not `%LOCALAPPDATA%`: Claude Desktop is a packaged app, and AppData written by the programs it starts is redirected into its package and deleted with it. The Data folder field of the extension and plugin is now optional. A database folder inside OneDrive, Dropbox, iCloud, Google Drive or Box is reported in `storage_warning`
- Renamed from `mcp-canadian-finance` to `finance-ca` (package, command, extension, repository). Remove an extension installed under the old name before installing this one; the data folder is unchanged
- Claude Code plugin `finance-ca` (`plugin/`): the server plus seven workflows as skills and slash commands (ingest statements, monthly review, bills and pay, subscriptions, net worth, tax season, fix categories), asking for the data folder and province when enabled
- `get_net_worth` takes `history_from` for the total at each month end
- `get_spending_summary` groups by `quarter`, `year` and `year_category`
- `get_recurring_charges` takes `direction: "in"` to find pay and benefits; semi-monthly next dates keep the 15th and the month end
- `get_bills` gives each regular bill its `cadence` and `next_expected_date`
- `get_recurring_charges` gives `next_expected_date` for each active charge, on its usual day of the month
- New tool `export_transactions` (30 of at most 30): the transactions a filter selects, written to a CSV file in
  the data folder's `exports` folder for a spreadsheet; health rows blank unless asked for, formulas defused
- `from` and `to` take a whole month (`2026-11`) or year (`2026`) as well as a date
- `set_category_rule` takes `rules`, up to 50 in one call: all checked first, so one refused rule stores none, then
  applied once
- The extension asks for a Province (optional); `estimate_tax` and `get_resp_status` say where the province came from,
  and when nothing set it, that Ontario was assumed, instead of using Ontario's figures silently
- Before the first statement is ingested, `list_accounts` (`nothing_stored`) and every no-coverage warning say nothing
  is loaded yet and point at `list_pending_statements`, instead of an empty list that reads as "no accounts"
- `ingest_statement` takes `paths`, up to 25 files in one call with one result each; the follow-ups that decide where a
  file goes stay one file at a time
- `get_spending_summary` takes `merchant_contains`, so one merchant's total ("how much at Costco") comes with its
  refunds and coverage warning instead of being added up from transaction rows
- coverage_warning writes consecutive missing months as one "YYYY-MM..YYYY-MM" run
- get_spending_summary lists at most `limit` groups (default 200) and sums the rest in `other`
- find_anomalies returns at most `limit` flags (default 100), newest first, and says when it cut the list
- A merchant search reports how many redacted rows it did not search (`rows_not_searched`)
- coverage_warning leads with `no_coverage` when no statement covers any of the range: its totals are unknown, not zero
- Every tool refuses an argument it does not take, instead of silently ignoring it
- Read tools refuse a reversed date range, an unknown account id and an unknown category name instead of returning empty results
- Card and account numbers written with dashes, dots or several spaces are masked to their last 4 digits
- Control and invisible characters removed from statement text before it is masked, categorized or
  stored (a card number split by zero-width spaces is now masked)
- Accented letters in either Unicode form (NFC or NFD) dedup as the same text
- OFX text decoded by its bytes, not its declared charset; Windows-1252 quotes, dashes and € read the same on every Node version
- French amount formats in CSV exports ("1 234,56", "12,34 $") and day/month/year dates, the
  order decided from the whole file
- French-language descriptions: card payments, transfers, payroll, fees, interest, cash, benefits,
  mortgage, property tax and registered contributions are recognised; accents are folded so a
  merchant printed with and without them groups as one
- Utilities in every province, income-tax payments to CRA and Revenu Québec (an Income Tax
  category under Financial), and more Quebec chains are recognised
- TD's chequing and card CSV layouts are checked against real downloads. Every other bank
  layout except OFX is **provisional**: written without a real file to check against. Corrections via the "Statement format" issue form.

### Rules data
- Tax years 2026 and 2027 (`src/rules/data/`), fetched from canada.ca with the URL and
  retrieval date of every figure; owner review pending. RRSP prior-year deadlines are CRA's
  published dates (March 2, 2026; March 1, 2027), not a 60-day count.

### Correctness
- Reconciliation (`opening + Σ amounts = closing`) on every statement that prints both balances;
  a batch that fails is stored but flagged, and every tool that depends on statements returns
  `coverage_warning` naming it (`test/coverage-warning-sweep.test.ts` lists every tool as checked
  or exempt). Missing months are reported the same way, and so are consecutive statements whose
  balances do not chain (transactions missing between them).
- Month-end balances derived inside reconciled statements (`statement_month_end`).
- The same files give the same answers whatever order they are ingested in, a replaced
  statement leaves no trace, and overlapping exports equal one export (natural-key dedup).
  Transfer pairs are recomputed over all rows; ambiguous matches are left unpaired.
- One account downloaded in two formats (a CSV without an account number, an OFX with one) is
  refused as `matches_other_account` instead of being stored twice under two account ids.
- Spending, cash flow and individual transactions always agree.
- "Today" is the user's local date, so a Canadian evening (or December 31) is not read as
  tomorrow (or next year).
- Two server processes on one database (Claude Desktop and another client) ingest and
  upgrade safely: decisions and writes happen under one `BEGIN IMMEDIATE` lock.
- A file with no readable row is refused and not stored, so it can be ingested again once readable.
- Before migrating an existing database, a copy is written to `data/finance.db.pre-v<N>.bak`;
  a database from a newer version is refused, unchanged.

### Privacy and safety
- No network access at runtime (release-gate test).
- Any run of 7+ digits in a description, failed row or warning is masked to its last 4.
- Health categories (Pharmacy, Dental, Vision, Practitioners) hide the merchant by default,
  including in failed rows, which are categorized when read; `redact_merchants` hides every
  merchant. Text filters never match a redacted row. Default rules recognise dental, vision and
  practitioner charges and Quebec pharmacies, in English and French; when a new version changes
  them, stored categories, transfer pairs and recurring charges are re-derived at startup. CSV parser errors never quote a field.
- stderr carries no financial data: errors are logged as name, masked message and stack frames.
- `set_category_rule` regular expressions run on V8's linear-time engine, so no pattern can
  hang the server; backreferences and lookaround are refused.
- Bounded inputs: files over 50 MiB are not read; descriptions over 200 characters are
  shortened; only the first 100 failed rows are kept; ids, names, lists and text arguments
  have size limits.
- Statement paths must resolve (after symlinks) inside the statements directory; errors do
  not reveal whether a file exists elsewhere.

### Interface
- `--home`, `--help`, `--version`; settings errors name the file and each problem.
- Compact JSON results; write tools are marked idempotent and are.

### Known gaps
- Parsers other than TD CSV and OFX are provisional until checked against real (altered) export lines.
- No OCR: scanned PDFs without a text layer are refused.
- Canadian-dollar accounts only: a US-dollar account is refused with the reason rather than
  summed into CAD totals.
- Tax estimate: federal plus provinces present in the rules data; only Ontario is tested.
- 2027 Additional CESG income bands follow ESDC's stated rule until ESDC publishes its 2027 table.
- The database is not encrypted; rely on OS disk encryption (README, "Privacy — what this does and doesn't protect").
