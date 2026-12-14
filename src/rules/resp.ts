/**
 * RESP grant engine (doc 05 §2.4). Per beneficiary, never merged: family plans
 * share contributions, grants are tracked per child.
 *
 * Inputs: the beneficiary's statement figures (contributions and CESG received,
 * as of facts_as_of) from upsert_account_facts, contributions seen after that
 * date, and the versioned rules data. Every rate, cap and age comes from the
 * data file.
 */
import { yearOf } from '../ingest/dates.js';
import { amountForPercentYield, applyPercent } from '../money.js';
import { listBeneficiaries, type Beneficiary } from '../facts/repository.js';
import type { DB } from '../store/db.js';
import type { RulesRegistry } from './loader.js';
import { observedFlows, sumOf } from './observed.js';
import type { RespRules } from './schema.js';

export interface BeneficiaryStatus {
  beneficiary_id: string;
  label: string;
  birth_year: number;
  account_id: string | null;
  age_this_year: number;
  facts_as_of: string | null;
  contributions_to_date_cents: number | null;
  contributions_this_year_cents: number;
  /** False when the statement figures are dated this year: earlier contributions this year are inside the total and cannot be separated. */
  contributions_this_year_complete: boolean;
  lifetime_contribution_room_cents: number | null;
  cesg_received_to_date_cents: number | null;
  /** Additional CESG part of the total, when known. It counts toward the lifetime cap but builds no carry-forward room. */
  additional_cesg_received_to_date_cents: number | null;
  /** Basic grant on contributions seen in past years after the statement figures' date: it has used up room, but is not in the received figure. */
  cesg_expected_since_facts_cents: number | null;
  cesg_lifetime_remaining_cents: number | null;
  annual_basic_grant_cents: number | null;
  carry_forward_grant_room_cents: number | null;
  grant_room_this_year_cents: number | null;
  max_grant_this_year_cents: number | null;
  contribution_for_max_grant_this_year_cents: number | null;
  grant_expected_on_contributions_this_year_cents: number | null;
  catch_up_years_available: number | null;
  years_of_eligibility_remaining: number | null;
  eligible_this_year: boolean | null;
  eligibility_conditional: boolean;
  additional_cesg: { extra_rate_percent: number; on_first_contribution_cents: number; expected_cents: number } | null;
  requires_user_input: string[];
  notes: string[];
}


function annualGrant(r: RespRules): number {
  return applyPercent(r.cesg_annual_eligible_contribution_cents, r.cesg_basic_rate_percent);
}

export function beneficiaryStatus(
  b: Beneficiary,
  rules: RulesRegistry,
  year: number,
  observed: { contributions: { date: string; amount_cents: number }[] },
  familyIncomeCents: number | null,
): BeneficiaryStatus {
  const r = rules.get(year)?.registered.resp;
  const age = year - b.birth_year;
  const after = observed.contributions.filter((c) => (b.facts_as_of === null || c.date > b.facts_as_of) && yearOf(c.date) <= year);
  const thisYear = after.filter((c) => yearOf(c.date) === year).reduce((s, c) => s + c.amount_cents, 0);
  const toDate = b.contributions_to_date_cents === null && after.length === 0 ? null : (b.contributions_to_date_cents ?? 0) + after.reduce((s, c) => s + c.amount_cents, 0);
  const requires: string[] = [];
  const notes: string[] = [];
  if (b.contributions_to_date_cents === null) requires.push('contributions_to_date_cents');
  if (b.cesg_received_to_date_cents === null) requires.push('cesg_received_to_date_cents');

  const s: BeneficiaryStatus = {
    beneficiary_id: b.beneficiary_id,
    label: b.label,
    birth_year: b.birth_year,
    account_id: b.account_id,
    age_this_year: age,
    facts_as_of: b.facts_as_of,
    contributions_to_date_cents: toDate,
    contributions_this_year_cents: thisYear,
    contributions_this_year_complete: b.facts_as_of === null || yearOf(b.facts_as_of) < year,
    lifetime_contribution_room_cents: null,
    cesg_received_to_date_cents: b.cesg_received_to_date_cents,
    additional_cesg_received_to_date_cents: b.additional_cesg_received_to_date_cents,
    cesg_expected_since_facts_cents: null,
    cesg_lifetime_remaining_cents: null,
    annual_basic_grant_cents: null,
    carry_forward_grant_room_cents: null,
    grant_room_this_year_cents: null,
    max_grant_this_year_cents: null,
    contribution_for_max_grant_this_year_cents: null,
    grant_expected_on_contributions_this_year_cents: null,
    catch_up_years_available: null,
    years_of_eligibility_remaining: null,
    eligible_this_year: null,
    eligibility_conditional: false,
    additional_cesg: null,
    requires_user_input: requires,
    notes,
  };
  if (!s.contributions_this_year_complete) {
    notes.push(`Statement figures are dated ${b.facts_as_of ?? ''}: contributions made earlier this year are inside contributions_to_date and are not counted in contributions_this_year.`);
  }
  if (!r) {
    requires.push(`rules data for ${year}`);
    return s;
  }

  const grant = annualGrant(r);
  const start = Math.max(b.birth_year, r.cesg_accrual_start_year);
  const lastYear = b.birth_year + r.cesg_last_eligible_age;
  s.annual_basic_grant_cents = grant;
  s.lifetime_contribution_room_cents = toDate === null ? null : r.lifetime_contribution_limit_cents - toDate;
  s.years_of_eligibility_remaining = Math.max(0, lastYear - Math.max(year, start) + 1);

  // Eligibility this year, including the contribution-history condition at the conditional ages.
  let eligible = year >= start && year <= lastYear;
  if (eligible && r.cesg_conditional_ages.includes(age)) {
    s.eligibility_conditional = true;
    if (b.cesg_condition_met === 0) eligible = false;
    if (b.cesg_condition_met === null) {
      requires.push('cesg_age_16_17_condition_met');
      notes.push(
        `At age ${age} CESG is paid only if, before the year the beneficiary turned ${r.cesg_condition.before_age}, contributions reached the data file's minimum total, or the minimum annual amount in enough separate years (rules data: registered.resp.cesg_condition).`,
      );
    }
  }
  s.eligible_this_year = eligible;

  const received = b.cesg_received_to_date_cents ?? 0;
  // Basic and Additional CESG share the lifetime cap; only basic CESG uses up grant room, because Additional CESG
  // never carries forward (ESDC RESP provider user guide §1.1.1, §5.4, §5.5.3).
  const additional = Math.min(b.additional_cesg_received_to_date_cents ?? 0, received);

  // Grant entitlement accrued in past years (each year's own figure where a data file exists), and the part used by
  // contributions seen since the statement: a figure dated last December knows nothing of this year's grant next January.
  let accrued = 0;
  let expected = 0;
  let assumed = false;
  for (let y = start; y < Math.min(year, lastYear + 1); y++) {
    const ry = rules.get(y)?.registered.resp;
    if (!ry) assumed = true;
    accrued += ry ? annualGrant(ry) : grant;
    if (r.cesg_conditional_ages.includes(y - b.birth_year) && b.cesg_condition_met === 0) continue;
    const ofYear = after.filter((c) => yearOf(c.date) === y).reduce((n, c) => n + c.amount_cents, 0);
    const room = Math.max(0, Math.min(accrued - (received - additional) - expected, r.cesg_lifetime_max_cents - received - expected));
    expected += Math.min(applyPercent(ofYear, r.cesg_basic_rate_percent), (ry ?? r).cesg_annual_max_grant_cents, room);
  }
  if (assumed) notes.push(`Years without a rules data file are assumed to have had ${year}'s basic grant amount.`);

  if (b.cesg_received_to_date_cents === null) return s;
  s.cesg_expected_since_facts_cents = expected;
  if (expected > 0) {
    notes.push(
      `cesg_expected_since_facts_cents is the basic grant that contributions seen after ${b.facts_as_of ?? 'the statement figures'}, in years before ${year}, should have attracted. It is taken off the grant room and the lifetime remaining; the next RESP statement's figures replace it.`,
    );
  }
  const lifetimeLeft = Math.max(0, r.cesg_lifetime_max_cents - received - expected);
  const basicReceived = received - additional + expected;
  const carry = Math.max(0, accrued - basicReceived);
  // Grant paid this year is inside a figure dated this year: anything beyond the past years' room used up this year's.
  const roomNow = Math.max(0, grant + accrued - basicReceived);
  if (b.additional_cesg_received_to_date_cents === null && received > 0 && r.additional_cesg.length > 0) {
    notes.push(
      'If cesg_received_to_date includes Additional CESG, carry_forward_grant_room is understated by that amount: Additional CESG builds no grant room. Record additional_cesg_received_to_date_cents from the statement to correct it.',
    );
  }
  s.cesg_lifetime_remaining_cents = lifetimeLeft;
  s.carry_forward_grant_room_cents = carry;
  s.catch_up_years_available = grant > 0 ? Math.floor(carry / grant) : 0;
  s.grant_room_this_year_cents = eligible ? roomNow : 0;
  const maxGrant = eligible ? Math.min(roomNow, r.cesg_annual_max_grant_cents, lifetimeLeft) : 0;
  if (eligible && !s.contributions_this_year_complete) {
    notes.push('Grant already paid this year is inside cesg_received_to_date and cannot be separated. The yearly maximum includes it, so max_grant_this_year_cents and contribution_for_max_grant_this_year_cents may be too high by that grant.');
  }
  s.max_grant_this_year_cents = maxGrant;
  s.grant_expected_on_contributions_this_year_cents = Math.min(applyPercent(thisYear, r.cesg_basic_rate_percent), maxGrant);
  let needed = Math.max(0, amountForPercentYield(maxGrant, r.cesg_basic_rate_percent) - thisYear);
  if (s.lifetime_contribution_room_cents !== null) needed = Math.min(needed, Math.max(0, s.lifetime_contribution_room_cents));
  s.contribution_for_max_grant_this_year_cents = needed;
  notes.push('Basic CESG carry-forward is limited per year by cesg_annual_max_grant_cents, so missed years are recovered gradually.');

  if (eligible && familyIncomeCents !== null) {
    const tier = r.additional_cesg.find((t) => familyIncomeCents <= t.max_family_income_cents);
    if (tier) {
      s.additional_cesg = {
        extra_rate_percent: tier.extra_rate_percent,
        on_first_contribution_cents: tier.on_first_contribution_cents,
        // Shares the lifetime cap with the basic grant paid this year.
        expected_cents: Math.min(
          applyPercent(Math.min(thisYear, tier.on_first_contribution_cents), tier.extra_rate_percent),
          Math.max(0, lifetimeLeft - (s.grant_expected_on_contributions_this_year_cents ?? 0)),
        ),
      };
    }
  } else if (eligible && r.additional_cesg.length > 0) {
    notes.push('Additional (income-tested) CESG is not included: family_net_income_cents is not on file for this RESP account.');
  }
  return s;
}

export function computeResp(db: DB, rules: RulesRegistry, year: number, today: string, beneficiaryId?: string, province?: string): Record<string, unknown> {
  const all = listBeneficiaries(db);
  const flows = observedFlows(db, 'resp');
  const byAccount = new Map<string, Beneficiary[]>();
  for (const b of all) if (b.account_id) byAccount.set(b.account_id, [...(byAccount.get(b.account_id) ?? []), b]);

  const income = (accountId: string | null): number | null => {
    if (!accountId) return null;
    const row = db.prepare(`SELECT fact_value FROM account_facts WHERE account_id = ? AND fact_key = 'family_net_income_cents'`).get(accountId) as
      | { fact_value: string }
      | undefined;
    return row ? Number(row.fact_value) : null;
  };

  const statuses = all
    .filter((b) => beneficiaryId === undefined || b.beneficiary_id === beneficiaryId)
    .map((b) => {
      const sole = b.account_id !== null && byAccount.get(b.account_id)?.length === 1;
      // Contributions seen on a family plan cannot be assigned to one child; only a single-beneficiary plan's are.
      const contributions = sole ? flows.filter((f) => f.type === 'contribution' && (f.account_id === b.account_id || (f.via === 'description' && byAccount.size === 1))) : [];
      const status = beneficiaryStatus(b, rules, year, { contributions }, income(b.account_id));
      const twins = all.filter((o) => o.beneficiary_id !== b.beneficiary_id && o.birth_year === b.birth_year && o.label.trim().toLowerCase() === b.label.trim().toLowerCase());
      if (twins.length > 0) {
        status.notes.unshift(
          `The same label and birth year are also on ${twins.map((o) => o.account_id ?? 'another plan').join(', ')}. If it is one child, CESG and the lifetime contribution limit are shared by all of the child’s plans, and each plan is worked out alone here: the grant room, the contribution for the maximum grant and the lifetime room are too high by what the other plan has used.`,
        );
      }
      return status;
    });

  const families = [...byAccount.entries()]
    .filter(([, bs]) => bs.length > 1)
    .map(([accountId, bs]) => {
      const since = bs.map((b) => b.facts_as_of ?? '').sort()[0] ?? '';
      const unassigned = flows.filter((f) => f.type === 'contribution' && f.account_id === accountId && f.date > since);
      return {
        account_id: accountId,
        beneficiaries: bs.map((b) => b.beneficiary_id),
        contributions_to_date_cents: bs.reduce((s, b) => s + (b.contributions_to_date_cents ?? 0), 0),
        cesg_received_to_date_cents: bs.reduce((s, b) => s + (b.cesg_received_to_date_cents ?? 0), 0),
        unallocated_observed_contributions_cents: sumOf(unassigned, 'contribution'),
        note: 'Family plan: contributions seen after the statement date are not assigned to a beneficiary. Update each beneficiary’s statement figures to include them.',
      };
    });

  const programs = province === undefined ? undefined : rules.get(year)?.registered.resp?.provincial_programs[province];
  return {
    as_of: today,
    beneficiaries: statuses,
    family_plans: families,
    provincial_programs: province === undefined ? null : { province, programs: programs ?? null },
    requires_user_input: all.length === 0 ? ['beneficiaries (upsert_account_facts on a resp account)'] : [],
  };
}
