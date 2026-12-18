---
name: tax-season
description: Gather the user's tax-year figures from their own records (finance-ca) - income slips, tax withheld, possible deductions and credits found in transactions, RRSP/TFSA/FHSA room and RESP grants - and estimate federal and provincial tax. Use for "get ready for taxes", "tax summary", "how much RRSP room do I have" or "will I owe tax". Takes an optional tax year.
---

# Tax season

The tax year is `$ARGUMENTS` if given, else the previous calendar year.

1. `get_income_and_tax_summary` for the year: slips on file, income and tax withheld.
   If a T4 is missing (an employer whose pay appears in the transactions): a T4 PDF in the
   inbox goes through `ingest_statement` (it returns the boxes read; call again with `payer` to
   store them); a photo of one you read, then `record_income_slip` with `source_file`; otherwise
   ask the user for its boxes. Never invent a figure.
   Only T4s and pay stubs are stored. For a T5, ask for its box 13 interest and pass it to
   `estimate_tax` as `other_income_cents`; its dividends, like capital gains and pension income,
   are not modelled (`unsupported`): say they are left out.
2. `list_potential_deductions` for the year: the user's spending in categories that commonly
   map to a deduction or credit (childcare, medical, moving, union dues, home office,
   donations, tuition), with totals and the CRA line, and the receipts on file for each
   (receipts the user has go in with `ingest_statement` `document`; `include_receipts` lists
   them, for checking against what the user has on paper). Eligibility is for the
   user, or their tax preparer, to confirm.
3. `get_registered_room` for `rrsp`, `tfsa` and `fhsa`, and `get_resp_status` if an RESP is on
   file. Where the answer has `requires_user_input`, ask the user for the figure from their CRA
   Notice of Assessment or My Account and store it with `upsert_account_facts`. A notice of
   assessment PDF in the inbox can be read by `ingest_statement`: call again with the RRSP
   `account_id` to store its deduction limit.
   **Never estimate contribution room**: only CRA can state it, and a guess can cause an
   over-contribution penalty.
4. `estimate_tax` with the income, CPP, EI and RRSP deduction from step 1, and the slips'
   `rpp_cents` plus `union_dues_cents` as `other_deductions_cents`: federal and
   provincial tax and the marginal and average rates. Compare it with the tax withheld for an
   idea of a balance owing or a refund. It is an estimate from versioned rules data (`rules_data_version`);
   say which year's rules it used and that the return itself decides.

Use labels for people ("me", "spouse"), never names. Report the figures; the user or their tax
preparer decides what to claim.
