---
name: year-review
description: Review one year of the user's money from their own statements (finance-ca) - income, spending and savings, which categories grew or shrank against the year before, the largest merchants, recurring costs, net worth change, and gaps in the data. Use for "how did this year go", "year in review", "compare 2026 with 2025" or "how has my spending changed over the years". Takes an optional year (YYYY); defaults to the last full year.
---

# Year review

The year is the one the user named (`$ARGUMENTS`, as YYYY), else the last full calendar year. The
year before it is the comparison; if the user named two years, compare those.

1. `get_coverage_gaps` for both years. A missing month makes that year's totals too low, so say
   which months are missing before any comparison, and compare only like with like (or say a
   year is partial).
2. `get_cash_flow` from January 1 of the earlier year to December 31 of the later one,
   `granularity: "year"`: money in, refunds, money out, net and savings rate per year. Then
   `granularity: "quarter"` for the reviewed year, to show when in the year it changed.
3. `get_spending_summary` over both years, `group_by: "year_category"`: each category in each
   year, and the change.
4. `get_spending_summary` for the reviewed year, `group_by: "merchant"`, `limit: 15`.
5. `get_recurring_charges`: the yearly cost of each, and any `amount_changes` dated in the year.
6. `get_net_worth` with `as_of` December 31 of the reviewed year and `history_from` its January:
   where it started and ended. Name any `excluded_accounts` and `accounts_not_on_file`, and where
   `accounts_changed` marks a month, say the change there is partly an account starting to count.
7. `get_income_and_tax_summary` for the year, if income slips are on file: pay, tax withheld.

Present: one line per year of in, out, kept; then a table of categories (earlier year, reviewed
year, change), largest changes first; then the top merchants; then recurring costs and net worth.
Use the `*_display` amounts.

Rules:
- Amounts are cents; negative is money out. Transfers between the user's own accounts, card
  payments included, are already left out of the totals: do not add them back.
- If any answer carries a `coverage_warning`, put it next to the figure it affects.
- A category that only appears in one year may be one that was renamed or filed differently:
  say so rather than calling it new spending.
- Report the figures. If the user asks what to change, reason it through with them from these
  figures; the server does not recommend.
