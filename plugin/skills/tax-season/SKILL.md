---
name: tax-season
description: Gather the user's tax-year figures from their own records (finance-ca) - income slips, tax withheld, possible deductions and credits found in transactions, RRSP/TFSA/FHSA room and RESP grants - and estimate federal and provincial tax. Use for "get ready for taxes", "tax summary", "how much RRSP room do I have" or "will I owe tax". Takes an optional tax year.
---

# Tax season

The tax year is `$ARGUMENTS` if given, else the previous calendar year.

1. `get_income_and_tax_summary` for the year: slips on file, income and tax withheld.
   If a slip is missing (a T4 from an employer whose pay appears in the transactions, a T5),
   ask the user for its boxes and store it with `record_income_slip`. Never invent a figure.
2. `list_potential_deductions` for the year: the user's spending in categories that commonly
   map to a deduction or credit (childcare, medical, moving, union dues, home office,
   donations, tuition), with totals and the CRA line. Eligibility is for the user, or their
   tax preparer, to confirm.
3. `get_registered_room` for `rrsp`, `tfsa` and `fhsa`, and `get_resp_status` if an RESP is on
   file. Where the answer has `requires_user_input`, ask the user for the figure from their CRA
   Notice of Assessment or My Account and store it with `upsert_account_facts`.
   **Never estimate contribution room**: only CRA can state it, and a guess can cause an
   over-contribution penalty.
4. `estimate_tax` with the income, CPP, EI and RRSP deduction from step 1: federal and
   provincial tax and the marginal and average rates. Compare it with the tax withheld for an
   idea of a balance owing or a refund. It is an estimate from versioned rules data (`rules_data_version`);
   say which year's rules it used and that the return itself decides.

Use labels for people ("me", "spouse"), never names. Report the figures; the user or their tax
preparer decides what to claim.
