---
name: registered-room
description: Report the user's RRSP, TFSA and FHSA contribution room and RESP grant status for a year from their own records and CRA figures (finance-ca). Use for "how much TFSA room do I have", "RRSP room", "FHSA room", "how much RESP grant is left" or "can I still contribute this year". Takes an optional tax year.
---

# Registered-account room

The tax year is `$ARGUMENTS` if given, else the current year.

1. Call `list_accounts` to see which RRSP, TFSA, FHSA and RESP accounts are on file and whose
   each is (the `person` fact).
2. For each plan type the user has (or asks about), call `get_registered_room` with
   `account_type` (`rrsp`, `tfsa`, `fhsa`), `tax_year`, and `person` when two people's plans
   are on file.
   - Where room is null and `requires_user_input` is set, ask the user for the CRA figure:
     the RRSP deduction limit on their latest Notice of Assessment, TFSA room on January 1 in
     CRA My Account, FHSA participation room on the Notice of Assessment or My Account.
     Store it as `cra_reported_room_cents` with `upsert_account_facts` (`create_account` if the
     plan has no statements), then call again. A notice of assessment PDF in the inbox:
     `ingest_statement` reads it, and a second call with the RRSP `account_id` stores the limit.
   - **Never estimate contribution room**: only CRA can state it, and a guess can cause an
     over-contribution penalty.
3. For an RESP, call `get_resp_status` for the year: per child, contributions, CESG received
   and still available, this year's grant room with carry-forward, and years of eligibility
   left. `contribution_for_max_grant_this_year_cents` is a calculation of the contribution
   that would attract the most basic grant, not a recommendation; present it as such.
4. Show one table per person: plan, CRA figure and its date, contributions and withdrawals
   seen, room remaining.

Say next to the figures:
- a `coverage_warning`: a contribution may be missing from the statements, so room may read
  too high;
- a `rules_data_status` other than verified: the annual limits are not yet confirmed;
- TFSA withdrawals add back to room only on January 1 of the next year.

Report the room; how much to contribute, and where, is the user's decision.
