---
name: net-worth
description: Report the user's net worth from their own account balances and stated property value, and how it changed month by month (finance-ca). Use for "what's my net worth", "how has my net worth changed" or "what do I own and owe".
---

# Net worth

1. `get_net_worth` with `history_from` set to the start of the period asked about (default:
   January of this year, as YYYY-MM).
2. Show assets and liabilities by account with each balance's date and `source`, then the total.
3. Show the `history` as a month-by-month table. Where `accounts_changed` is true, say which
   account joined or left the total (compare `accounts_counted` with the point before): that
   jump is not money gained or lost.
4. List `excluded_accounts` with their reasons, and `accounts_not_on_file` (accounts money went
   to that are not stored, whose balances are not in the total).

Rules:
- A `coverage_warning` with `balances_left_out` means the total is wrong in the direction it
  states (too high when money owed is left out). Put that next to the total.
- A balance the user typed in is only as current as its date. A newer statement, or the
  balance stated through `upsert_account_facts`, brings it up to date.
