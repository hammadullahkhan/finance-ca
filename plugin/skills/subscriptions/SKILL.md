---
name: subscriptions
description: List the user's subscriptions and other recurring charges with their yearly cost, price changes, and ones that seem to have stopped, from their own statements (finance-ca). Use for "what subscriptions do I have", "what do my subscriptions cost a year" or "did any prices go up".
---

# Subscriptions

1. `get_recurring_charges` (default 12-month lookback). If `cadences_outside_window` names
   `annual`, call again with `lookback_months: 25` so yearly renewals show.
2. Group the active ones (`appears_active: true`) by category. For each: merchant, cadence,
   typical amount, `annualized_cost_display`, `next_expected_date`.
3. Then, separately:
   - price changes: entries in `amount_changes`, with the dates and from/to amounts;
   - series that look stopped (`appears_active: false`), with `last_seen`; if `later_charges`
     is set, the merchant is still charging, at another amount or interval;
   - amounts that vary (`amount_varies`): the typical figure is a median.
4. Total the annualized cost of the active ones.

Health merchants show only as their category unless the user asks for the detail
(`include_sensitive_detail: true`). Report the figures; the server makes no recommendations.
