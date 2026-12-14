# 05 — Canadian Rules Engine

This module holds the Canada-specific arithmetic: registered account limits,
tax brackets, and mortgage math. It is the second piece of genuine public value
after the parsers.

## 1. The cardinal rule: rules data is versioned, not hard-coded

Every dollar limit, bracket, and rate changes annually. Hard-coding them in
TypeScript guarantees the tool silently gives stale answers every January.

```
src/rules/data/
├── 2025.json
├── 2026.json
├── 2027.json
└── README.md       # provenance rules for contributors
src/rules/schema.ts   # zod shape of a data file, no values
src/rules/loader.ts   # loads + validates; malformed files are reported, not used
```

The build copies `src/rules/data/*.json` to `dist/rules/data/`. Figures
usually come from several CRA pages, so a file also carries
`sources: [{ topic, url, retrieved_on }]` alongside the primary
`retrieved_from`.

Every file carries provenance:

```json
{
  "tax_year": 2026,
  "data_version": "2026.1",
  "retrieved_from": "https://www.canada.ca/...",
  "retrieved_on": "2026-01-15",
  "verified_by": "hammad",
  "status": "verified",
  "registered": { "tfsa": { "annual_limit_cents": 0 } },
  "tax": {
    "federal": { "brackets": [], "credit_rate_percent": 0, "basic_personal_amount": { "max_cents": 0 } },
    "provincial": { "ON": { "brackets": [], "credit_rate_percent": 0, "basic_personal_amount": { "max_cents": 0 }, "surtax": [], "health_premium": [] } }
  },
  "deductions": [ { "key": "medical", "categories": ["Pharmacy"], "cra_line": "", "description": "", "url": "https://www.canada.ca/..." } ],
  "medical_expense_threshold": { "percent_of_net_income": 0, "max_cents": 0 }
}
```

`status` ∈ `verified` | `unverified` | `projected`.

**Every tool that reads this data returns `rules_data_version` and `status` in
its response** (as `rules_data_tax_year`, `rules_data_version`,
`rules_data_status` — `missing` when no file exists for the year, which is
never silently replaced by another year — `rules_data_retrieved_on`,
`rules_data_problems` and `rules_data_note`). If status is not `verified`, the model is obliged to say the
figures are unconfirmed. This is how the tool stays honest about staleness
instead of pretending.

### 1.1 No numbers in this spec

This document deliberately contains **no dollar figures**. Writing them here
would create a second, un-versioned source of truth that drifts. The rules
engine's numbers live only in `src/rules/data/*.json`, populated during
development directly from canada.ca and CRA pages, with the retrieval date
recorded.

**First task when building this module:** pull the current year's figures from
the CRA source, record the URL and date, and mark `status: "verified"`.
Do not populate these from memory or from a blog post.

## 2. Registered accounts

### 2.1 Design decision: the server never reconstructs contribution room

Contribution room depends on the user's entire lifetime history — every year of
earned income, every past contribution, every withdrawal, pension adjustments.
The server cannot see any of that.

**Therefore:**
- Authoritative room comes from the user's CRA My Account / Notice of
  Assessment, entered once via `upsert_account_facts` with an `as_of_date`.
- The server does arithmetic **forward** from that figure using contributions
  it can actually see in transactions.
- Every response includes `room_basis: { cra_figure_cents, as_of_date }` and
  `staleness_days`.

- Room is a person's. With two people's plans on file each account carries a
  `person` label, and room is worked out for one person at a time; when whose a
  figure is cannot be told, room is `null` (doc 02 `get_registered_room`).

A tool that guesses room is a tool that eventually causes an over-contribution
penalty. This design makes that impossible.

### 2.2 RRSP

Computed: contributions observed year-to-date, deduction room remaining against
the user-supplied CRA figure, and the marginal tax effect of an additional
contribution (via `estimate_tax`).

Must handle: the early-year deadline, where a contribution can be deducted
against either tax year. It is CRA's published date, stored per year as
`prior_year_contribution_deadline` — not a 60-day count, since CRA moves it
when day 60 is a weekend (2025 tax year: March 2, 2026). Contributions up to
it are returned with `attributable_to_years: [prev, current]` rather than
being assigned silently.

### 2.3 TFSA

Computed: contributions and withdrawals observed per year, running room against
the CRA figure.

Must handle: **withdrawn amounts are restored to room on January 1 of the
following year, not immediately.** This is the single most common TFSA
over-contribution mistake. The engine models the re-contribution date
explicitly and returns `recontribution_available_on`.

### 2.4 RESP — the highest-value calculation in this project

For a family with multiple children this is where the real money is, because
the grant match is free money with a use-it-or-carry-it-forward rule most
people don't track.

Per beneficiary, the engine computes:

| Output | Meaning |
|---|---|
| `contributions_to_date_cents` | from facts + observed transactions |
| `lifetime_contribution_room_cents` | lifetime cap minus contributions |
| `cesg_received_to_date_cents` | from user-supplied statement figure (basic + Additional) |
| `additional_cesg_received_to_date_cents` | the Additional CESG part, if the statement shows it |
| `cesg_lifetime_remaining_cents` | lifetime grant cap minus received |
| `grant_room_this_year_cents` | current year entitlement + carry-forward. Carry-forward = room accrued − **basic** CESG received: Additional CESG never carries forward and uses no grant room, but basic + Additional share the lifetime cap (ESDC RESP provider user guide §1.1.1, §5.4, §5.5.3) |
| `contribution_for_max_grant_this_year_cents` | **the actionable number** |
| `years_of_eligibility_remaining` | based on birth year and age cutoffs |
| `catch_up_years_available` | unused grant years carried forward |

Rules the engine must encode (all figures from the versioned data file):
- Basic grant is a percentage match on annual contributions, capped per year
- Unused grant room carries forward, but **only one extra year's worth can be
  claimed in any single year** — this is why "just contribute a lot once" does
  not recover a decade of missed grants
- A lifetime grant maximum per beneficiary
- Eligibility ends at a specific age; the final years have additional
  contribution-history conditions
- Additional income-tested grant amounts exist and vary by family income
- Provincial programs exist in some provinces; Ontario has none currently —
  the data file should carry a `provincial_programs: {}` key per province so
  this is explicit rather than an omission

> **Multi-beneficiary note:** family RESP plans share contributions but grants
> are tracked per beneficiary. The engine models beneficiaries individually and
> reports the family aggregate separately. Do not merge them.

### 2.5 FHSA

Annual limit, lifetime limit, carry-forward of unused room (which only begins
accruing after the account is opened — a detail that trips people up), and
interaction with the RRSP Home Buyers' Plan.

Relevance here is for the children in future years rather than immediately, but
the structure is cheap to include once the registered-account framework exists.

## 3. Tax estimation

Scope: a **reasonable estimate**, clearly labelled as such. Not a filing engine.

```
taxable income
  → federal brackets → federal tax
  → provincial brackets (ON default) → provincial tax
  → apply basic personal amounts (federal + provincial)
  → apply specified non-refundable credits
  → return { federal, provincial, total, average_rate, marginal_rate }
```

Also returns `marginal_savings_per_1000_rrsp_cents` — the number that makes an
RRSP contribution decision concrete.

Every response carries `"estimate_only": true` and the bracket data version.

The data file's `tax` section holds, per level: brackets, the credit rate,
the basic personal amount (with optional phase-down between two incomes), the
Canada employment amount, surtax tiers on basic tax, and health-premium tiers
on taxable income. `additional_credit_amounts_cents` takes the base amounts of
other non-refundable credits. `tax.payroll` holds the employee CPP rates and
the CPP, CPP2 and EI maximums; `payrollRelief` splits what was paid between a
credit and a deduction as CRA's T4127 does (K2 and F5). Provincial low-income reductions are not
modelled (an estimate may overstate tax at low incomes; the response says so).

### 3.1 Deliberately out of scope for v1

Self-employment and business income, capital gains inclusion, dividend gross-up
and tax credits, computing CPP/EI from a salary (the amounts paid are an input), OAS clawback, alternative minimum tax,
foreign income, trusts. Each would need to be correct to be worth having, and
each is a project of its own.

Out-of-scope inputs return an explicit
`{ "unsupported": ["capital_gains"] }` rather than silently ignoring them.

## 4. Deduction and credit surfacing

`list_potential_deductions` maps the user's own observed spending categories to
CRA line numbers:

| Category | CRA concept |
|---|---|
| Childcare | child care expenses |
| Pharmacy / Dental / Vision / Practitioners | medical expenses (subject to a threshold) |
| Donations | charitable donations |
| Tuition | tuition amount (line 32300) |
| Union Dues | professional and union dues |
| Home Office | employment expenses, if eligible |
| Moving | moving expenses, if eligible |

All seven are in the data for every year shipped (until 2026-12-14 only the
first three were, so the rest were never listed).

Every category in the left column exists in the default category set (doc 03),
with its CRA line in the year's rules data file (`deductions`: categories,
line, description, CRA page) — line numbers are CRA data too, so they are
versioned like every other figure. "Medical" is reported as **one total** across the four
Health leaves, never itemized (doc 06 §3.1).

What it returns: the category, the user's total, the CRA line number, and a
link to the relevant CRA page.

What it does **not** return: whether the user is eligible, or whether they
should claim it. Eligibility depends on facts the server does not have, and the
answer belongs with an accountant.

## 5. Mortgage math

### 5.1 Canadian conventions — the reason this can't use an off-the-shelf library

| Convention | Canada | US (what libraries assume) |
|---|---|---|
| Compounding on fixed mortgages | **Semi-annual**, not in advance | Monthly |
| Term vs. amortization | Distinct: 5-year term inside 25-year amortization | Term = amortization |
| Renewal | Mandatory at term end, at whatever rate then prevails | None |
| Payment frequency | Monthly, semi-monthly, biweekly, **accelerated biweekly** | Monthly |
| Prepayment | Annual privilege as % of original principal | Varies |

The periodic rate conversion for a semi-annually compounded Canadian fixed
mortgage:

```
i_periodic = (1 + annual_rate / 2) ^ (2 / payments_per_year) - 1
```

Getting this wrong produces payment figures that are off by enough to be
embarrassing but not obviously wrong — which is worse than a large error. It
needs a dedicated test against a known lender amortization schedule.

Implementation (`src/mortgage/engine.ts`): interest per payment is
`roundCents(balance × i)`; the payment is rounded to the cent, so a
rounding residual is cleared by a small final payment. Whether a lender folds
it into the last scheduled payment instead is settled by the lender-schedule
test. A loan of known length already does: its last payment takes the rounding,
so a 60-month loan ends at payment 60. At renewal both baseline and scenario re-amortize over the baseline's
remaining amortization, so they stay comparable; the payment is spread over
the payments left, also on an accelerated schedule, whose shorter payoff
already reflects the larger payments. `project_mortgage` returns a
yearly schedule by default (`schedule: full` for every payment).

### 5.2 `project_mortgage` outputs

Baseline plus scenario, side by side:
- Balance at term end
- Interest still to pay to term end, from today
- Interest still to pay over the full amortization, from today
- Months saved vs. baseline
- Interest saved vs. baseline
- Whether a proposed lump sum exceeds the remaining annual prepayment privilege

Accelerated biweekly must be modelled correctly: 26 payments of (monthly ÷ 2),
which is 13 monthly-equivalents per year, not 12. That extra payment is the
whole point of the option and the engine must show its effect.

### 5.3 Renewal scenarios

`project_mortgage` accepts `rate_at_renewal_percent`. The **model** supplies
the scenarios to compare — the server never predicts rates. It computes what a
given rate would mean. `amortization_months_at_renewal` re-amortizes the scenario
over a length chosen at renewal, as a lender sets up a new mortgage: an
accelerated schedule then pays half (or a quarter) of the monthly payment. The
baseline keeps what is left of the current amortization, so the two show what a
longer or shorter one costs.

### 5.4 Lines of credit

A HELOC has no amortization and usually no fixed payment. It is modelled with one
charge a month, `roundCents(balance × rate ÷ 12)`; the lender charges each
day's balance, so a real month differs a little. Without a `payment_cents` fact
each payment is that interest and the balance never falls.

## 6. Testing requirements

- Every registered-account rule gets a test with a worked example and a comment
  citing the CRA page it came from
- Mortgage math is validated against at least one real lender amortization
  schedule, matched to the cent, using the rounding rule in doc 01 §5.1 (or
  the lender's documented convention where it differs)
- `src/rules/data/*.json` is schema-validated on load; a malformed or
  `unverified` file is loaded but surfaces in every dependent tool's output
- A test asserts that **no dollar figure appears outside `src/rules/data/`**
  (`test/no-hardcoded-figures.test.ts`). Precisely, it scans `src/**/*.ts`,
  excluding `src/rules/data/`, and fails on:
  1. any `$` followed by a digit, in code, strings or comments
  2. any numeric literal ≥ 1000 (every annual limit is ≥ $10, i.e. ≥ 1000
     cents)
  3. in `src/rules/**` only: any numeric literal outside a short structural
     allowlist (`0`, `1`, `2`, `12`, `26`, `52`, `100`). This catches rates and
     ages, such as a grant match percentage or an eligibility age cutoff, which
     change by policy and belong in the data file too.

  A line can opt out with a trailing `// not-a-figure: <reason>` comment. The
  test prints every opt-out so review sees them.

  **Out of scope for the scan:** `test/`, `docs/` and fixtures. Tests need
  concrete amounts. A rules test that uses a real CRA figure must name the tax
  year whose data file it is checking, so the test fails loudly when that file
  changes rather than drifting.
