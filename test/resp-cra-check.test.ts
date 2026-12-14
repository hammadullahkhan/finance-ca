/**
 * Phase 3 exit check: the RESP engine against hand calculations from the CRA
 * and ESDC rules, using the real 2026 data file (src/rules/data/2026.json).
 *
 * Rules used for the hand calculations (retrieved 2026-12-10):
 *  [CRA-CESG] https://www.canada.ca/en/revenue-agency/services/tax/individuals/topics/registered-education-savings-plans-resps/canada-education-savings-programs-cesp/canada-education-savings-grant-cesg.html
 *    - 20% of annual contributions, max $500 per beneficiary ($1,000 with unused grant room)
 *    - lifetime max $7,200; room of $500 a year from 2007 ($400 for 1998–2006)
 *    - paid up to the end of the calendar year the beneficiary turns 17
 *    - at 16 and 17 only if $2,000 before the end of the year they turned 15,
 *      or $100 a year in at least four years before then
 *  [ESDC-CESG] https://www.canada.ca/en/services/benefits/education/education-savings/savings-grant.html
 *    - 20% of the first $2,500; Additional CESG Table 2 for 2026:
 *      under $58,523 → +$100 (max yearly CESG $600); $58,523–$117,045 → +$50 ($550); above → $500
 *  [ESDC-UG] RESP provider user guide (ESDC), https://www.canada.ca/content/dam/canada/employment-social-development/migration/documents/assets/portfolio/docs/en/reports/resp_promoters/user_guide/index/RESP-UG-EN.pdf
 *    - §1.1.1: Additional CESG cannot carry forward and does not affect the grant room
 *    - §5.4: the sum of Basic and Additional CESG cannot exceed $7,200
 *    - §5.5.3: the carry-forward calculation depends solely on the Basic CESG amounts
 *  [CRA-RESP] https://www.canada.ca/en/revenue-agency/services/tax/individuals/topics/registered-education-savings-plans-resps/resp-contributions.html
 *    - lifetime contribution limit $50,000 per beneficiary
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Beneficiary } from '../src/facts/repository.js';
import { loadRules } from '../src/rules/loader.js';
import { beneficiaryStatus } from '../src/rules/resp.js';

const rules = loadRules(join(import.meta.dirname, '..', 'src', 'rules', 'data'));
const YEAR = 2026;

const child = (o: Partial<Beneficiary> & { birth_year: number }): Beneficiary => ({
  beneficiary_id: 'ben_test',
  label: 'test',
  account_id: 'resp-1',
  contributions_to_date_cents: 0,
  cesg_received_to_date_cents: 0,
  additional_cesg_received_to_date_cents: null,
  facts_as_of: '2025-12-31',
  cesg_condition_met: null,
  ...o,
});
const contributions2026 = (cents: number): { contributions: { date: string; amount_cents: number }[] } => ({
  contributions: cents > 0 ? [{ date: '2026-06-01', amount_cents: cents }] : [],
});

describe('RESP vs CRA/ESDC, tax year 2026', () => {
  it('A: child born 2020, nothing contributed or received yet', () => {
    // Room accrued 2020–2025: 6 × $500 = $3,000 [CRA-CESG]. This year: $500 + carry, capped at $1,000.
    // $1,000 of grant needs $1,000 / 20% = $5,000 of contributions.
    const s = beneficiaryStatus(child({ birth_year: 2020 }), rules, YEAR, contributions2026(0), null);
    expect(s.carry_forward_grant_room_cents).toBe(300000);
    expect(s.catch_up_years_available).toBe(6);
    expect(s.max_grant_this_year_cents).toBe(100000);
    expect(s.contribution_for_max_grant_this_year_cents).toBe(500000);
    expect(s.years_of_eligibility_remaining).toBe(12); // 2026 through 2037, the year they turn 17
  });

  it('A2: the same child contributes $2,500 in 2026 → $500 grant', () => {
    const s = beneficiaryStatus(child({ birth_year: 2020 }), rules, YEAR, contributions2026(250000), null);
    expect(s.grant_expected_on_contributions_this_year_cents).toBe(50000);
    expect(s.contribution_for_max_grant_this_year_cents).toBe(250000); // another $2,500 reaches the $1,000 cap
  });

  it('B: ESDC Table 2 — maximum yearly CESG by 2026 family income on a $2,500 contribution', () => {
    // Under $58,523: $500 + $100 = $600; between: $500 + $50 = $550; above $117,045: $500 [ESDC-CESG].
    const total = (income: number): number => {
      const s = beneficiaryStatus(child({ birth_year: 2024 }), rules, YEAR, contributions2026(250000), income);
      return (s.grant_expected_on_contributions_this_year_cents ?? 0) + (s.additional_cesg?.expected_cents ?? 0);
    };
    expect(total(5000000)).toBe(60000);
    expect(total(8000000)).toBe(55000);
    expect(total(15000000)).toBe(50000);
  });

  it('C: age 17 in 2026, $6,900 received — the $7,200 lifetime cap binds', () => {
    // Born 2009: turns 17 in 2026, the last eligible year [CRA-CESG]. Lifetime left $300 → $1,500 contribution.
    const b = child({ birth_year: 2009, cesg_received_to_date_cents: 690000, contributions_to_date_cents: 3450000, cesg_condition_met: 1 });
    const s = beneficiaryStatus(b, rules, YEAR, contributions2026(0), null);
    expect(s.eligible_this_year).toBe(true);
    expect(s.cesg_lifetime_remaining_cents).toBe(30000);
    expect(s.max_grant_this_year_cents).toBe(30000);
    expect(s.contribution_for_max_grant_this_year_cents).toBe(150000);
    expect(s.years_of_eligibility_remaining).toBe(1);
  });

  it('C2: age 16/17 without the contribution-history condition → no grant; unknown → asked for', () => {
    const notMet = beneficiaryStatus(child({ birth_year: 2010, cesg_condition_met: 0 }), rules, YEAR, contributions2026(250000), null);
    expect([notMet.eligible_this_year, notMet.max_grant_this_year_cents, notMet.grant_expected_on_contributions_this_year_cents]).toEqual([false, 0, 0]);
    const unknown = beneficiaryStatus(child({ birth_year: 2010 }), rules, YEAR, contributions2026(0), null);
    expect(unknown.eligibility_conditional).toBe(true);
    expect(unknown.requires_user_input).toContain('cesg_age_16_17_condition_met');
  });

  it('D: age 18 in 2026 → no longer eligible', () => {
    const s = beneficiaryStatus(child({ birth_year: 2008 }), rules, YEAR, contributions2026(250000), null);
    expect([s.eligible_this_year, s.max_grant_this_year_cents, s.years_of_eligibility_remaining]).toEqual([false, 0, 0]);
  });

  it('E: near the $50,000 lifetime contribution limit, the contribution needed is capped by the room left', () => {
    const b = child({ birth_year: 2015, contributions_to_date_cents: 4900000, cesg_received_to_date_cents: 500000 });
    const s = beneficiaryStatus(b, rules, YEAR, contributions2026(0), null);
    expect(s.lifetime_contribution_room_cents).toBe(100000);
    expect(s.contribution_for_max_grant_this_year_cents).toBe(100000);
  });

  it('F: born in 2026 → eligible in the birth year, no carry-forward yet', () => {
    const s = beneficiaryStatus(child({ birth_year: 2026 }), rules, YEAR, contributions2026(0), null);
    expect([s.eligible_this_year, s.carry_forward_grant_room_cents, s.max_grant_this_year_cents]).toEqual([true, 0, 50000]);
  });

  it('G: Additional CESG received builds no grant room — carry-forward counts basic CESG only', () => {
    // Born 2016: room 2016–2025 = 10 × $500 = $5,000. Received $4,400, of which $1,000 Additional [ESDC-UG §5.5.3]
    // → basic $3,400 → carry-forward $5,000 − $3,400 = $1,600 (not $600).
    const b = child({ birth_year: 2016, cesg_received_to_date_cents: 440000, additional_cesg_received_to_date_cents: 100000 });
    const s = beneficiaryStatus(b, rules, YEAR, contributions2026(0), null);
    expect(s.carry_forward_grant_room_cents).toBe(160000);
    expect(s.cesg_lifetime_remaining_cents).toBe(280000); // $7,200 − $4,400: both kinds count [ESDC-UG §5.4]
    expect(s.max_grant_this_year_cents).toBe(100000);
  });

  it('H: near the cap, basic + Additional this year cannot exceed $7,200 in total', () => {
    // Received $7,100 → $100 left. $2,500 contributed at income under $58,523: basic $100, Additional $0.
    const b = child({ birth_year: 2012, cesg_received_to_date_cents: 710000, additional_cesg_received_to_date_cents: 100000 });
    const s = beneficiaryStatus(b, rules, YEAR, contributions2026(250000), 5000000);
    expect(s.grant_expected_on_contributions_this_year_cents).toBe(10000);
    expect(s.additional_cesg?.expected_cents).toBe(0);
  });

  it('J: in January, the grant on last year\'s contributions is no longer room, though the statement predates it', () => {
    // Born 2019, statement of 2025-12-31: basic CESG $1,000. $2,400 contributed in 2026 → $480 [CRA-CESG].
    // Room 2019–2026 = 8 × $500 = $4,000 − $1,000 − $480 = $2,520; lifetime $7,200 − $1,480 = $5,720.
    const b = child({ birth_year: 2019, contributions_to_date_cents: 500000, cesg_received_to_date_cents: 100000 });
    const s = beneficiaryStatus(b, rules, 2027, contributions2026(240000), null);
    expect(s).toMatchObject({ cesg_expected_since_facts_cents: 48000, carry_forward_grant_room_cents: 252000, cesg_lifetime_remaining_cents: 572000, contributions_this_year_cents: 0 });
    expect(s.notes.join(' ')).toMatch(/the next RESP statement's figures replace it/);
    // $8,000 in one year attracts $1,000, the most a year pays; with $300 of lifetime left, $300.
    expect(beneficiaryStatus(b, rules, 2027, contributions2026(800000), null).cesg_expected_since_facts_cents).toBe(100000);
    expect(beneficiaryStatus(child({ birth_year: 2010, cesg_received_to_date_cents: 690000 }), rules, 2027, contributions2026(800000), null)).toMatchObject({ cesg_expected_since_facts_cents: 30000, cesg_lifetime_remaining_cents: 0 });
    // Asked about 2026 itself, the same contributions are this year's; asked about 2025, they have not happened.
    expect(beneficiaryStatus(b, rules, 2026, contributions2026(240000), null)).toMatchObject({ cesg_expected_since_facts_cents: 0, carry_forward_grant_room_cents: 250000, contributions_this_year_cents: 240000 });
    expect(beneficiaryStatus(b, rules, 2025, contributions2026(240000), null).contributions_to_date_cents).toBe(500000);
  });

  it('I: when the split is unknown, the result says carry-forward may be understated', () => {
    const s = beneficiaryStatus(child({ birth_year: 2016, cesg_received_to_date_cents: 440000 }), rules, YEAR, contributions2026(0), null);
    expect(s.carry_forward_grant_room_cents).toBe(60000);
    expect(s.notes.join(' ')).toMatch(/additional_cesg_received_to_date_cents/);
  });
});
