---
name: records-check
description: Check whether the user's finance-ca records are complete and trustworthy - missing months, statements that did not add up, balances that do not chain, accounts money goes to that are not on file, and files waiting in the inbox - and say what to download to close each gap. Use for "are my records complete", "is anything missing", "can I trust these totals" or before a review or tax season. Takes an optional period (YYYY or YYYY-MM to YYYY-MM).
---

# Records check

The period is `$ARGUMENTS` if given, else January of this year to today.

1. Call `list_accounts`: each account, the dates its statements cover, its latest balance date,
   and whether any statement failed to reconcile.
2. Call `get_coverage_gaps` with `from` and `to` for the period (and `by_year: true` when it spans
   more than a year: `months_by_year` shows each account's months as x stored, . missing):
   - `gaps`: months with no statement, and `uncovered_days`, per account;
   - `balance_breaks`: statements whose balances do not chain, so rows are missing between
     them or a file belongs to another account;
   - `accounts_not_on_file`: payments or transfers to accounts that are not stored, whose
     spending and balance are in no total.
   - `possible_continuations`: an account that seems to carry on under a new id (a replaced
     card). Ask the user; if so, store the old one's `closed_date` with `upsert_account_facts`, or
     its last balance keeps counting in net worth.
3. For an account with a statement that failed to reconcile, call `list_accounts` with
   `include_statements` for its `batch_id`, then `get_ingest_report` for that batch: its
   warnings and the rows that could not be read.
4. Call `list_pending_statements`: files in the inbox not loaded yet, and `inbox_problem`.

Report as a short checklist, one line per account:
- complete for the period, or which months or days are missing;
- statements that did not add up, with the reason from the report;
- an account whose newest statement ends well before today: the recent months are missing;
- accounts not on file, by the name they appear under;
- files waiting in the inbox (offer the `ingest-statements` workflow).

For each gap, say what would close it: which account's statement or export, for which dates.
Totals that depend on a gap carry a `coverage_warning` until it is closed.
