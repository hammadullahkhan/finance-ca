---
name: monthly-review
description: Review one month of the user's spending and income from their own statements (finance-ca) - totals by category, change from the months before, unusual charges, and gaps in the data. Use for "how did I do last month", "monthly review" or "where did my money go". Takes an optional month (YYYY-MM); defaults to the last full month.
---

# Monthly review

The month is the one the user named (`$ARGUMENTS`, as YYYY-MM), else the last full month.

1. `get_cash_flow` for that month and the two before it, `granularity: "month"`: money in,
   refunds, money out, net and savings rate per month.
2. `get_spending_summary` for the month, `group_by: "category"`; then for the three months,
   `group_by: "month_category"`, to show which categories moved.
3. `get_spending_summary` for the month, `group_by: "merchant"`, `limit: 10`.
4. `find_anomalies` for the month.
5. `get_recurring_charges`: name any charge whose `first_seen` falls in the month (new) and any
   `amount_changes` dated in it.

Present a short table of categories (this month, the average of the two before, the change),
then the top merchants, then anything unusual. Use the `*_display` amounts.

Rules:
- Amounts are cents; negative is money out. Transfers between the user's own accounts, card
  payments included, are already left out of the totals: do not add them back.
- If any answer carries a `coverage_warning`, put it next to the figure it affects: a missing
  statement makes that total too low.
- Report the figures. If the user asks what to change, reason it through with them from these
  figures; the server does not recommend.
