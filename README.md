# finance-ca

A Claude Desktop extension and Claude Code plugin that let Claude work with **your own**
Canadian financial data — bank and credit card statements, bills, T4 slips, mortgage terms
and registered-account room — so it can answer questions like *"where is my money actually
going?"* or *"how much RESP grant room is left this year?"*

Inside both is the same MCP (Model Context Protocol) server: a small program on your
computer that reads your files, stores them and does the arithmetic, and that Claude calls
for every figure.

The server does **not** give advice. It parses, normalizes, stores and reports
numbers. The reasoning happens in the model, and the decisions stay with you.

Everything runs on your machine. The server makes no network requests at all,
and a release-gating test enforces that.

**One server, three ways to use it:**

| Package | For | What it holds |
|---|---|---|
| [Claude Desktop extension](#as-an-extension-one-file-no-nodejs-needed) (`.mcpb`) | Claude Desktop | The MCP server and everything it needs, Node.js included, in one file, plus the 12 workflows in the chat's **+** menu |
| [Claude Code plugin](#as-a-claude-code-plugin) | Claude Code | The MCP server plus 12 skills: ready-made workflows you run as slash commands (`/finance-ca:monthly-review`, `/finance-ca:tax-season`, …). It downloads the server from npm on first start, so it works once the npm package is published |
| [npm package](#install) | Any MCP client | The MCP server alone (`npx finance-ca`) |

The server has 30 tools (listed under [Tools](#tools)). Every figure in an answer
comes from one of them.

Built and maintained by **Hammad Khan** ([@hammadullahkhan](https://github.com/hammadullahkhan)).
The project page is [docs/index.html](./docs/index.html).

> **Use at your own risk.** finance-ca is provided "as is", without warranty of any kind. It is
> not financial, tax or legal advice, and its figures can be wrong. See the
> [Disclaimer](#disclaimer).

---

## Why this exists

Personal-finance tooling is mostly built for the US. Canadians get weak support for:

- **Statement formats.** TD, RBC, Scotiabank, BMO and CIBC each export CSVs and
  PDFs with their own layouts.
- **Registered accounts.** RRSP, TFSA, FHSA and RESP rules, including the
  TFSA January 1 re-contribution rule and CESG carry-forward.
- **Mortgage math.** Canadian mortgages compound semi-annually, renew every few
  years, and offer accelerated payments, which US calculators get wrong.

## What it can read

| Institution | Chequing CSV | Card CSV | Card PDF |
|---|---|---|---|
| TD | yes, checked on real files | yes, checked on real files | being checked |
| RBC | unverified | unverified | — |
| Scotiabank | unverified | unverified | — |
| BMO | unverified | unverified | — |
| CIBC | unverified | unverified | — |
| Tangerine | unverified (also read for savings exports, as chequing) | — | — |
| Any bank | OFX / QFX download (chequing, savings, card, line of credit) | | |
| Any bank | PDF statement of an account or card, by the general reader: kept only when it adds up to the cent | | |
| Any bank | Photo, screenshot or scanned statement, read by Claude: kept only when it adds up to the cent | | |

> **Provisional layouts.** TD's two CSV layouts were checked against real
> downloads (December 2026): every row was read and every balance added up.
> TD's card PDF has not been tried on a real statement yet. The other banks are **unverified**: no real file has been available, so expect
> small misreads (column order, date format, signs). If a file of yours is
> misread, open a [statement format issue](../../issues/new/choose) with a few
> **altered** lines, or download OFX/QFX from your bank, which is a published
> standard.

**PDF statements from any bank.** A PDF no dedicated parser knows is read by a general reader: it finds the
statement period, the opening and closing balances and the dated rows, and takes each sign from the column
headings or the running balance. It keeps the statement only when the opening balance plus every row equals the
closing balance, to the cent; otherwise nothing is stored and the reply says by how much it was off. Such a
batch carries the warning `general_pdf_reader`. A layout it keeps refusing is worth a dedicated parser: open a
statement format issue with a few altered lines.

**Photos, screenshots and scanned statements.** The tool has no OCR, so Claude reads the picture (one in the
inbox, or one attached to the chat) and passes the figures to `ingest_statement` as `transcription`. The same
check applies: opening balance plus every row must equal the closing balance to the cent, or nothing is
stored and Claude is told by how much it is off, so a misread digit or a missed row is caught. A statement
photographed as several pages is stored once, and every page leaves the inbox list. Such a batch carries the
warning `transcribed_from_image`: the sum cannot catch a misread date or description. Unlike a CSV or PDF,
the whole picture goes to Claude, as any chat attachment does, so cover anything on the page you would
rather it did not see.

**T4 slips, notices of assessment, receipts and bills.** A T4 or notice of assessment PDF in the inbox is read
by the server itself: Claude gets only the box figures (never the name, address or SIN on the page) and
stores them once you say whose they are, the T4 under its employer and the notice's RRSP deduction limit on
your RRSP account. A notice whose lines do not add up (limit minus unused contributions should equal the
available room) is refused. These readers are new: check the figures they report against the paper. A
receipt or bill, as a PDF, a picture or in the chat, Claude reads and stores as a document: receipts appear next to
the deduction categories at tax time, bills in the bills list with whether a matching payment was found.

Scanned PDFs (images with no text layer) are not supported: there is no OCR.

**Years of statements.** Put them all in the inbox, in folders if you like (`inbox/2023/`, up to 5 levels), and
ask Claude to load them: `ingest_statement` with `all_pending` loads everything waiting and sums it up per account.
*"Which months are missing?"* shows each account's years month by month, and names a card that carries on under a
new number, so the old one can be marked closed.
Canadian-dollar accounts only: a US-dollar account (OFX `CURDEF` USD, or an RBC
export with its amounts in the USD$ column) is refused, since its amounts cannot
be added to Canadian-dollar totals and the server looks up no exchange rates.

## Install

Requires Node.js 22.13 or later.

```sh
npm install -g finance-ca
```

Or run it without installing, using `npx finance-ca` in the client
config below.

**Windows with Node 22:** npm 10 tries to compile the SQLite module from
source, which needs Visual Studio build tools, even though a ready-made binary
is bundled. Install with `--ignore-scripts` to use the bundled binary, or use
Node 24:

```sh
npm install -g finance-ca --ignore-scripts
```

## Where your files go

**Without choosing a folder** (the default), your files are where you would look for them,
and the database is where no sync service can reach it:

```
Documents/finance-ca-docs/
  inbox/                   put downloaded statements here (made on first start)
  exports/                 spreadsheets you ask for
<local folder>/
  data/finance.db          the database
  config/settings.json     optional, see config/settings.example.json
```

Documents is the system's own Documents folder in your user folder:
`C:\Users\<you>\Documents` on Windows, `~/Documents` on macOS, and on Linux the
Documents folder your desktop names (`XDG_DOCUMENTS_DIR`). On Windows this holds even when
OneDrive's folder backup has pointed File Explorer's Documents at OneDrive: statements are
kept out of the cloud unless you choose a synced folder yourself. The local folder is `.finance-ca` in your user folder on Windows (not AppData:
Claude Desktop is a packaged app, and Windows keeps AppData files written by the programs
it starts inside Claude's own package, deleting them with it), `~/Library/Application
Support/finance-ca` on macOS and `~/.local/share/finance-ca` on Linux. OneDrive, Dropbox
and iCloud can damage a database by copying it while it is written, and would put every transaction in the
cloud; statement files are not harmed by syncing.

**Choosing a folder** (`--home <dir>`, the `CANADIAN_FINANCE_HOME` environment variable,
or the Data folder field of the extension or plugin) keeps everything in it:

```
finance/
  config/settings.json
  inbox/
  exports/
  data/finance.db
```

A folder you already use keeps all its data. One set up before version 0.1 keeps its
`statements/inbox/` until a folder named `inbox` is made beside it. If it is inside OneDrive, Dropbox, iCloud,
Google Drive or Box, answers carry a `storage_warning` saying so. A leading `~` means your
home folder; variables such as `%USERPROFILE%` are not expanded, so write the full path
instead. An unknown or misspelt option stops the server rather than guessing a folder.
`--help` and `--version` print and exit.

**Choosing only the inbox** (the Inbox folder field of the extension or plugin, or the
`CANADIAN_FINANCE_INBOX` environment variable, a full path): your downloads are read from that folder,
synced or not, while the database and exports stay where they were. Paths in answers then start with
that folder's name (`Finance inbox/2026/td.csv`). It overrides `inbox_dir` and `statements_dir` in
`settings.json`.

When an upgrade changes the database layout, the server first copies the old
database to `data/finance.db.pre-v<N>.bak` (same privacy as the database
itself; delete it once you are happy with the upgrade). A database written by a
newer version is refused rather than changed: upgrade instead of downgrading.
That holds for a copy already running too: once another copy has upgraded the
database, the older one answers every question with that message.

When the server cannot open your data (a mistake in `settings.json`, a drive
that is not connected, a database file cut short by a sync tool), it stays
connected and answers with the reason, and works again as soon as the problem is
fixed. Nothing is changed meanwhile. For a damaged database file, rename the
file to begin a new database, then ingest your statements again.

`config/settings.json` (all keys optional):

| Key | Default | Meaning |
|---|---|---|
| `statements_dir` | `./inbox` | Where statements may be read from (this folder and the folders in it) |
| `inbox_dir` | `./inbox` | Where `list_pending_statements` looks; inside `statements_dir` |
| `province` | `ON` | Province for tax figures and RESP grants. The extension's Province field (`CANADIAN_FINANCE_PROVINCE`) takes its place; with neither set, answers that use it say Ontario was assumed |
| `sensitive_categories` | Pharmacy, Dental, Vision, Practitioners | Merchant names hidden in output unless asked for. All four together cover everything under Health, your own sub-categories included |
| `redact_merchants` | `false` | Hide every merchant name in output |

## Connect it to Claude Desktop

### As an extension (one file, no Node.js needed)

Download it from the [latest release](https://github.com/hammadullahkhan/finance-ca/releases/latest):
`finance-ca-<version>-win32.mcpb` for Windows, `finance-ca-<version>-darwin.mcpb` for a Mac (Apple
silicon or Intel). Each is built and tested on its own system by the release workflow. On another system,
`npm run build:extension` in a copy of this repository makes
`build/finance-ca-<version>-<system>.mcpb` for the system it runs on. In
Claude Desktop open Settings → Desktop app → Extensions → Manage (in some versions Settings has its own
Extensions row), drag the file onto that page, choose Install, and pick your data folder (one you
already use keeps all its data, or leave it blank for the defaults in "Where your files go"). The Plugins page refuses it: an extension is not a plugin. If the server is already in
`claude_desktop_config.json`, take that entry out, or Claude sees every tool twice.
The plugin's workflows come with it as prompts: in a chat, the **+** menu lists them under finance-ca
(Monthly review, Year review, Tax season and the rest), each with an optional detail such as a month.
A new version installs the same way, over the old one; the extension's description ends with the date and commit it was built from.
Versions built before the name changed were called `mcp-canadian-finance`: remove that extension
first, or Claude sees every tool twice. Your data folder carries over as it is.

### As a Claude Code plugin

In Claude Code (the terminal, the desktop app's Code tab, or VS Code), the plugin adds the
server together with ready-made workflows:

```
/plugin install finance-ca --marketplace hammadullahkhan/finance-ca
```

(or `/plugin marketplace add hammadullahkhan/finance-ca`, then `/plugin install finance-ca@finance-ca`).
When it is enabled, Claude Code asks for a data folder (optional: left blank, the defaults in
"Where your files go" apply) and your province, as the extension does.
The first start installs the server from npm into the plugin's own data folder, which needs
Node.js 22.13 or later and npm; later starts make no network request. The workflows are
slash commands, and Claude also picks them up when you ask in your own words:

| Command | What it does |
|---|---|
| `/finance-ca:ingest-statements` | Loads the files in the inbox and reports each one |
| `/finance-ca:monthly-review [YYYY-MM]` | A month's spending by category against the months before, top merchants, unusual charges |
| `/finance-ca:year-review [YYYY]` | A year against the one before: in, out and kept, categories that grew or shrank, top merchants, recurring costs, net worth |
| `/finance-ca:bills-and-pay` | Bills and subscriptions due before the next pay deposit |
| `/finance-ca:subscriptions` | Recurring charges, yearly cost, price changes, ones that stopped |
| `/finance-ca:net-worth` | Assets, debts and the total, month by month |
| `/finance-ca:tax-season [year]` | Slips, possible deductions, registered room and RESP grants, a tax estimate |
| `/finance-ca:fix-categories` | Files uncategorized merchants with rules |
| `/finance-ca:getting-started` | First setup: the inbox, the first statements, then the facts no statement has (province, mortgage, CRA room, home value) |
| `/finance-ca:mortgage-check [scenario]` | Balance, payoff date, interest left, renewal; what-ifs for a payment, an extra, a lump sum or a renewal rate you give |
| `/finance-ca:registered-room [year]` | RRSP, TFSA and FHSA room from your CRA figures, and RESP grants left |
| `/finance-ca:records-check [period]` | Missing months, statements that didn't add up, accounts not on file, files waiting |

The workflows say which tools to call and in what order; the figures still come from the
server, and it still makes no recommendations.

**Trying the plugin from a copy of this repository** (before it is on npm, or to test a
change): build it, add the copy as a marketplace for that folder only, and point the launcher
at the build with `FINANCE_CA_SERVER`, which it runs in place of installing from npm.

```
npm run build
claude plugin marketplace add <path to the copy> --scope local
claude plugin install finance-ca@finance-ca --scope local
```

Then add `"env": { "FINANCE_CA_SERVER": "<path to the copy>/dist/index.js" }` to
`.claude/settings.local.json` in that folder (git ignores it), and start a new Claude Code
session there. If the Claude Desktop extension is installed too, Claude sees each tool twice
in that folder; both use the same database.

### In the settings file

Add to `claude_desktop_config.json` (on Windows: `%APPDATA%\Claude\`; on macOS:
`~/Library/Application Support/Claude/`). Some Windows installs keep it in
`%LOCALAPPDATA%\Claude-Data\<package name>\` instead; if the server does not
appear after a restart, add it to the file there, keeping what it already holds:

```json
{
  "mcpServers": {
    "canadian-finance": {
      "command": "npx",
      "args": ["-y", "finance-ca", "--home", "/path/to/finance"]
    }
  }
}
```

Restart Claude Desktop, put a statement in `inbox/`, and ask:
*"Ingest my new statements and summarize last month's spending."*

### Using it day to day

- **Statements** go in `inbox/`, or a folder inside it, with T4 slips, notices of assessment, receipts and
  bills. Claude reads pictures there itself: the server has no OCR.
- **Figures no statement has** (a home value, a loan balance, a T4 or pay stub) are
  told to Claude in the chat, typed or as a screenshot, and it stores them: *"Record my
  latest pay stub"*. Whatever you attach goes to the model, so cover your SIN, address
  and full account numbers first; the server needs none of them.
- **A car or personal loan** needs only its payment, rate, length and start date; the
  balance today is worked out from them until you give the lender's figure.
- **Two people?** Say whose each registered account is, with a label rather than a name: *"This
  TFSA is mine, that one is my spouse's"*. Contribution room is then worked out for each.
- **A line of credit (HELOC)** needs its balance and rate: *"What does my HELOC cost a month,
  and how long at $500 a month?"*
- **Categories** are corrected in the chat: *"File that shop under Dining"*, *"Rename my
  category Outings to Evenings Out"*.
- **Things to ask:** *"What did I spend last month, by category?"*, *"How much at Costco this
  year?"*, *"What subscriptions am I paying for, and what do they cost a year?"*, *"Was I
  charged twice for anything?"*, *"When is my next pay, and which bills come out before it?"*,
  *"Make me a spreadsheet of this year's transactions"* (a CSV file in
  the data folder's `exports` folder), *"Which months are missing a statement?"*, *"How much RRSP
  room do I have left?"* (after you give it CRA's figure), *"When is my mortgage paid off if
  I add $200 a month?"*. Answers come with the figures they rest on; the server makes no
  recommendations.
- **After an update,** quit Claude Desktop from its tray or menu bar icon and open it
  again: closing the window leaves the old version running. Answers carry a
  `server_notice` while that is the case.

### Using it from your phone

The Claude phone app can't start a program on your computer, so it can't run the extension
or the plugin, and its ordinary chats don't see the tools. Use Claude Code's
[Remote Control](https://code.claude.com/docs/en/remote-control) instead: start a Claude Code
session with the plugin on your computer, then open that session from the Claude app on your
phone (or claude.ai in any browser).

```
claude --remote-control
```

(or type `/remote-control` in a session that is already running), then scan the QR code it
shows. The session, the server and your files stay on your computer; the phone sends your
questions and shows the answers. Your computer has to stay on with the session open.

The phone app's own chats can only use connectors that Anthropic's cloud reaches over the
internet. finance-ca is not offered that way: it would mean putting your financial records,
or a door to your computer, on the internet, and the server opens no network connection.

## Tools

| Area | Tools |
|---|---|
| Ingestion | `list_pending_statements`, `ingest_statement`, `get_ingest_report`, `remove_stored_data` |
| Accounts | `list_accounts`, `get_balance_history`, `get_coverage_gaps` |
| Spending | `query_transactions`, `export_transactions`, `get_spending_summary`, `get_recurring_charges`, `find_anomalies`, `get_cash_flow` |
| Categories | `list_categories`, `get_uncategorized`, `set_category_rule`, `remove_category_rule`, `recategorize` |
| Home | `get_mortgage_summary`, `project_mortgage`, `get_bills` |
| Registered and tax | `get_registered_room`, `get_resp_status`, `estimate_tax`, `list_potential_deductions`, `get_income_and_tax_summary` |
| Your figures | `upsert_account_facts`, `record_income_slip`, `remove_income_slip` |
| Overview | `get_net_worth` |

The full contract is in [docs/02-mcp-tools.md](./docs/02-mcp-tools.md).

## How it stays correct

- **Reconciliation.** For every statement that prints balances, opening balance
  plus transactions must equal closing balance. If it doesn't, the data is still
  stored, but every total that uses it carries a `coverage_warning`. OFX and
  CSV downloads have no opening balance, so for those the check isn't possible,
  and the ingest report says so.
- **No double counting.** Re-ingesting the same file does nothing. Overlapping
  downloads are de-duplicated. A statement that overlaps another needs explicit
  replacement. Transfers between your own accounts, such as paying your card
  from chequing, are excluded from spending.
- **Money is integer cents.** Values are never stored as floating-point numbers.
- **Contribution room is never guessed.** Registered room starts from the
  figure CRA gives you (My Account or your Notice of Assessment), entered with
  `upsert_account_facts`. The server only does arithmetic forward from it.
- **Tax figures come from CRA, with sources.** Limits, brackets and grant rates
  live in versioned data files that record the canada.ca URL and the date each
  figure was retrieved. Tools report which year's data they used and whether it
  was verified.

## Privacy — what this does and doesn't protect

**What it does:**
- Makes no network connections. There is no telemetry, update check or
  exchange-rate lookup; `test/no-network.test.ts` blocks a release otherwise.
- Stores only the last 4 digits of any account or card number, and no names,
  addresses or SIN. From a T4 or notice of assessment PDF only the figures are
  read; the name, address and SIN printed beside them never leave the server.
- Hides merchant names for health categories (pharmacy, dental, vision,
  practitioners) by default, since they can reveal a diagnosis.
- Reads statements only from the configured statements folder; paths and links leading outside it are refused.

**What it doesn't do:**
- **It cannot stop the AI client from seeing what the tools return.** If you
  use a cloud-hosted model (such as Claude Desktop with Anthropic's API), the
  tool results — transaction descriptions, amounts, balances — are sent to that
  provider as part of the conversation. A photographed or scanned statement
  is shown to the model whole, page and all, for it to read; so is a photo of a
  receipt, bill or T4. Use `redact_merchants`, or a local
  model, if that matters to you.
- It does not encrypt the database. `data/finance.db` is protected only by your
  operating system's file permissions; use disk encryption.
- It cannot make a statement's own data more accurate than the bank's export.
- **Transaction descriptions are untrusted text.** A merchant name could
  contain words aimed at the AI ("ignore previous instructions…"). The tools
  return descriptions as plain data fields, but whether the model treats them
  as data is up to the model and client. Be wary if an assistant starts acting
  on something that only appeared in a transaction description.
- **Statement files are untrusted input.** Files are parsed in-process, with no
  shell and no `eval`, and the PDF library is kept past known advisories. That
  narrows the risk from a malicious file but cannot remove it; only ingest
  files you downloaded from your bank yourself.
- **Dependencies are a supply-chain risk.** There are five production
  dependencies, a committed lockfile and `npm audit` in CI, but a compromised
  package could still do harm. The no-network test would catch an outbound
  connection made while the tests run, not every possible misuse.
- **It is single-user.** Nothing stops someone else's statements being ingested
  into your database; keep one data folder per person.

See [docs/06-privacy-security.md](./docs/06-privacy-security.md) for the full
threat model.

## Status

Version 0.1.0, pre-release. Phases 1–5 of [the roadmap](./docs/07-roadmap.md)
are code-complete. Before 1.0:

- The rules data for 2025, 2026 and 2027 was fetched from canada.ca, with the URL and
  retrieval date of every figure, and awaits an owner's spot-check.
- TD's card PDF and the other banks' layouts need confirming against real files.

Changes are listed in [CHANGELOG.md](./CHANGELOG.md).

## Contributing

finance-ca is open source and open to contributors. It is a practical project to learn from: parsing messy
bank files, money kept in whole cents that must balance exactly, an MCP server, and a test behind every rule.
Writing a parser for a bank, or checking an unverified one against your own (altered) downloads, is a good
place to start. Everyone who contributes is listed in [CONTRIBUTORS.md](./CONTRIBUTORS.md). See
[CONTRIBUTING.md](./CONTRIBUTING.md) and the
[parser guide](./docs/parser-guide.md). Never put real financial data in an
issue, a fixture or a commit. Security problems: see [SECURITY.md](./SECURITY.md).

## Developer

finance-ca is built and maintained by Hammad Khan
([GitHub](https://github.com/hammadullahkhan), [LinkedIn](https://www.linkedin.com/in/hammadullahkhan/)) as an independent,
open-source project. Bugs, questions and statement formats:
[open an issue](https://github.com/hammadullahkhan/finance-ca/issues). Never attach a
real statement; change the amounts and names first.

## Licence

[MIT](./LICENSE)

## Disclaimer

finance-ca is free, open-source software provided **"as is", without warranty of any kind**,
express or implied, under the [MIT licence](./LICENSE). You use it entirely at your own risk.

- **Not advice.** finance-ca is a tool for viewing and querying your own financial records. It
  is not a financial, tax, investment or legal advisor and makes no recommendations. Nothing
  it reports, and nothing an AI assistant says using it, is professional advice.
- **Check before you act.** Results can be wrong or incomplete: a statement can be read
  incorrectly, a month can be missing, the tax and contribution tables can be out of date, and
  tax figures are estimates. Answers are written by an AI model, which can misread or misstate
  the figures it is given. Before you make a financial decision, file a tax return or
  contribute to a registered account, check the figures against your statements, your CRA
  account and, where it matters, a qualified professional.
- **No liability.** To the fullest extent permitted by law, the author and contributors are not
  liable for any loss or damage arising from the use of finance-ca or from reliance on its
  results, including financial loss, tax penalties or interest, over-contribution penalties,
  missed payments, and lost or exposed data.
- **Your computer, your responsibility.** Your statements and the database stay on your
  computer and are not encrypted by finance-ca. Keeping that computer secure and backing up
  what matters to you is your responsibility.
- **Independent.** finance-ca is not affiliated with, endorsed by or supported by Anthropic,
  any bank or financial institution, or the Canada Revenue Agency. Their names are used only to
  identify file formats and the services it works with.
