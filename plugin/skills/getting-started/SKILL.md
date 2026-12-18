---
name: getting-started
description: Set up finance-ca for a new user - find the inbox, load the first statements, then ask for the facts no statement holds (province, mortgage terms, CRA contribution room, home value) and store them. Use for "set me up", "get started", "first time", "how do I start" or when list_accounts shows nothing stored.
---

# Getting started

Go step by step and ask one topic at a time. Skip a step that does not apply to the user.

1. **What is stored.** Call `list_accounts`. If accounts are already there, say which and
   offer to fill in only what is missing (steps 4 and 5).
2. **The inbox.** Call `list_pending_statements`. Tell the user the `inbox_folder`: that is
   downloaded statements go, every year mixed together, folders allowed. To keep them in a
   folder of their own choosing, the Inbox folder field of the extension (or plugin) settings
   does that. If `inbox_problem` is set, pass it on. If nothing is waiting, explain what to
   download (the "download transactions" CSV or an OFX/QFX file for each account and card, or
   PDF statements; from CRA My Account, T4 slips and notices of assessment; receipts and bills
   if they want them on record) and stop until the files are there.
3. **Load them.** Call `ingest_statement` with `all_pending: true` (again with its
   `next_cursor` until none is left). Only `ok` wrote anything; `already_ingested` and
   `already_stored` were stored before. Work through `needs_attention`: for each pass on its message, ask the user for what
   it needs, and call again for that file. A `tax_document` (a T4 or notice of assessment) is
   stored by calling again with `payer` or the RRSP `account_id`; a `needs_reading` picture or PDF
   you read (the `ingest-statements` skill says how). Say plainly when a statement did not
   add up (`balance_reconciles` false).
4. **Facts no statement holds.** Ask about each that applies; store answers with
   `upsert_account_facts`, using `create_account` for an account with no statements:
   - **Province.** If an answer says a province was assumed, tell the user where to set it for
     good: the Province field of the Claude Desktop extension, or
     `/plugin configure finance-ca@finance-ca` in Claude Code.
   - **Two people in the household.** Label accounts with the `person` fact ("me",
     "spouse"). Never store names.
   - **Mortgage or loan.** Lender, `rate_type`, `rate_percent`, `payment_cents`,
     `payment_frequency`, `original_principal_cents`, `amortization_months`,
     `term_start_date`, `term_end_date` (renewal), and `balance_cents` with its date in
     `as_of_date`. The lender's annual statement or online banking shows these.
   - **RRSP, TFSA, FHSA.** `cra_reported_room_cents`, exactly as CRA shows it: the RRSP
     deduction limit on the Notice of Assessment, TFSA room on January 1 in CRA My Account,
     FHSA participation room. Never estimate contribution room: only CRA can state it. A
     notice of assessment PDF from step 3 already gives the RRSP figure.
   - **RESP.** One entry per child in `beneficiaries` with a label and birth year only.
   - **Home value** (optional): `property_assessed_value_cents`, for net worth.
   Figures can come from a screenshot the user attaches; ask them to cover their SIN, name
   and address first. Store account numbers as the last 4 digits at most.
5. **First look.** Call `get_uncategorized`. If merchants are waiting, offer the
   `fix-categories` workflow, then the `monthly-review` one (or `year-review` with a year or
   more of statements).

Close with what is stored now, what is still missing, and where new statements go. Report
facts; never advise what to do with the money.
