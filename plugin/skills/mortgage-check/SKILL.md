---
name: mortgage-check
description: Report the user's mortgage, loan or line of credit from their own records (finance-ca) - balance, rate, payoff date, interest left, renewal date, prepayment privilege - and work out "what if" scenarios such as a higher payment, a monthly extra, a lump sum or a renewal rate. Use for "how is my mortgage doing", "when will my mortgage be paid off", "what if I pay more" or "what happens at renewal". Takes an optional scenario in plain words.
---

# Mortgage check

The scenario to work out is `$ARGUMENTS` if given.

1. Call `get_mortgage_summary` (pass `account_id` for a loan, a line of credit, or when there
   is more than one mortgage). If `requires_user_input` lists missing terms, ask the user for
   them (the lender's annual statement or online banking shows them), store them with
   `upsert_account_facts`, and call again.
2. Report: the balance and the date it is from, `scheduled_balance_today_cents`, rate and
   rate type, the regular payment and how the next one splits into interest and principal,
   payoff date and months left, interest to the end of the term and in total, the renewal
   date (`term_end_date`) and the annual prepayment privilege.
3. For each scenario the user asks about, call `project_mortgage` with only what they gave:
   `payment_cents` (a new regular payment), `extra_monthly_cents`, `lump_sum_cents` with
   `lump_sum_date`, `rate_at_renewal_percent`, or `amortization_months_at_renewal`.
   Show baseline and scenario side by side: payoff date, interest to term end and in total,
   balance at renewal, payment after renewal, then months and interest saved.
   - Never predict a renewal rate. Use a rate the user names; if they want to compare several,
     run one scenario per rate.
   - Say when a lump sum is over the prepayment privilege, and when `negative_amortization`
     means the payment does not cover the interest.
   - A variable-rate projection assumes today's rate holds; say so.

Amounts in `project_mortgage` are owed as positive numbers. Report the numbers; whether to
prepay, renew or invest elsewhere is the user's decision, so give no recommendation.
