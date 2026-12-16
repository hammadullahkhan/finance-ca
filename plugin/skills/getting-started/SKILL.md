---
name: getting-started
description: Set up finance-ca for a new user - find the inbox, load the first statements, then ask for the facts no statement holds (province, mortgage terms, CRA contribution room, home value) and store them. Use for "set me up", "get started", "first time", "how do I start" or when list_accounts shows nothing stored.
---

# Getting started

Go step by step and ask one topic at a time. Skip a step that does not apply to the user.

1. **What is stored.** Call `list_accounts`. If accounts are already there, say which and
   offer to fill in only what is missing (steps 4 and 5).
2. **The inbox.** Call `list_pending_statements`. Tell the user the `inbox_folder`: that is
   where downloaded statements go. If `inbox_problem` is set, pass it on. If nothing is
   waiting, explain what to download from the bank's website (the "download transactions"
   CSV for chequing, savings or a card, or an OFX/QFX file; TD card statements as PDF) and
   stop until the files are there. Scans and photos are not read.
3. **Load them.** Call `ingest_statement` with `paths` (at most 25 per call). Only `ok` and
   `already_ingested` stored anything; for any other status pass on its message, ask the user
   for what it needs, and call again for that file. Say plainly when a statement did not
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
     FHSA participation room. Never estimate contribution room: only CRA can state it.
   - **RESP.** One entry per child in `beneficiaries` with a label and birth year only.
   - **Home value** (optional): `property_assessed_value_cents`, for net worth.
   Figures can come from a screenshot the user attaches; ask them to cover their SIN, name
   and address first. Store account numbers as the last 4 digits at most.
5. **First look.** Call `get_uncategorized`. If merchants are waiting, offer the
   `fix-categories` workflow, then the `monthly-review` one.

Close with what is stored now, what is still missing, and where new statements go. Report
facts; never advise what to do with the money.
