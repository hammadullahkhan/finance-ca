---
name: bills-and-pay
description: Show the user's upcoming bills and subscriptions against their next pay or benefit deposit, from their own statements (finance-ca). Use for "what's coming out before payday", "upcoming bills", "when is my next pay" or "can I cover my bills this month".
---

# Bills and pay

1. `get_recurring_charges` with `direction: "in"`: regular deposits (pay, benefits, pension)
   with `cadence`, `typical_amount_cents` and `next_expected_date`.
2. `get_recurring_charges` (money out) and `get_bills`: each active charge's
   `next_expected_date` and typical amount. A bill and a recurring charge with the same
   `recurring_id` are the same series: list it once.
3. Lay out a timeline from today to the next pay date (or to the end of the month if the user
   asked about the month): each expected charge with its date and amount, then the total.
4. For the balance available, use `get_balance_history` for the chequing account the charges come
   from (its latest balance and date) and say how old that balance is.

Rules:
- `next_expected_date` is an estimate: banks move charges around weekends and holidays. Say so
  once.
- A series with `appears_active: false` is not expected again; leave it out.
- A `coverage_warning` means a statement is missing: some charges may not be on the list.
