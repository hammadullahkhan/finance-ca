/**
 * The real 2025 rules data (src/rules/data/2025.json). These tests name the
 * tax year on purpose (doc 05 §6). Sources: the canada.ca pages in the file.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_RULES_DIR, loadRules, rulesMeta } from '../src/rules/loader.js';
import { estimate, payrollRelief, type TaxInput } from '../src/rules/tax.js';
import { createHarness } from './helpers/harness.js';

const registry = loadRules(DEFAULT_RULES_DIR);

/** Ontario tax for a year, with the CPP, CPP2 and EI paid. */
function ontario(year: number, income: Pick<TaxInput, 'employment_income_cents' | 'rrsp_deduction_cents'>, paid: [number, number, number]): ReturnType<typeof estimate> {
  const tax = registry.get(year)?.tax;
  const on = tax?.provincial['ON'];
  if (!tax?.federal || !on || !tax.payroll) throw new Error(`${String(year)} tax data missing`);
  const relief = payrollRelief(tax.payroll, ...paid);
  return estimate(tax.federal, on, { other_income_cents: 0, additional_credit_amounts_cents: 0, ...income, cpp_deduction_cents: relief.deduction_cents, cpp_ei_credit_base_cents: relief.credit_base_cents });
}

describe('rules data 2025', () => {
  it('loads cleanly, verified, every page on canada.ca, and has everything the later years have', () => {
    expect(registry.problems).toEqual([]);
    expect(registry.years()).toEqual([2025, 2026, 2027]);
    expect(rulesMeta(registry, 2025)).toMatchObject({ rules_data_status: 'verified', rules_data_note: null });
    const d = registry.get(2025);
    for (const s of [...(d?.sources ?? []), ...(d?.deductions ?? [])]) expect(s.url).toMatch(/^https:\/\/www\.canada\.ca\//);
    const shape = (year: number): string[] => {
      const r = registry.get(year);
      return [...Object.keys(r?.registered ?? {}), ...Object.keys(r?.tax ?? {}), ...Object.keys(r?.tax.provincial ?? {}), ...(r?.deductions ?? []).map((x) => x.key)].sort();
    };
    expect(shape(2025)).toEqual(shape(2026));
    // https://www.canada.ca/…/rrsp-contribution-receipt-return/contribution-year.html: tax year 2024, "January 1, 2025 to March 3, 2025"
    expect(d?.registered.rrsp?.prior_year_contribution_deadline).toBe('2025-03-03');
  });

  it('worked example: $100,000 salary with its CPP, CPP2 and EI, Ontario, 2025', () => {
    // last-year.html (brackets), indexation page 2025 column, T4127 121st ed. Table 8.2 and K2 (maximum base CPP 3,356.10):
    //   enhanced CPP 4,034.10 × 1/5.95 + 396 = 1,074.00 → taxable 98,926.00
    //   federal 57,375 × 14.5% (8,319.38) + 41,551 × 20.5% (8,517.96) = 16,837.34; credits (16,129 + 1,471 + 3,356.10 + 1,077.48) × 14.5% = 3,194.87 → 13,642.47
    //   Ontario 52,886 × 5.05% + 46,040 × 9.15% = 6,883.40; credits (12,747 + 4,433.58) × 5.05% = 867.62 → 6,015.78
    //   surtax 20% × (6,015.78 − 5,710) = 61.16; health premium 750
    const r = ontario(2025, { employment_income_cents: 10000000, rrsp_deduction_cents: 0 }, [403410, 39600, 107748]);
    expect(r.taxable).toBe(9892600);
    expect(r.federal.basic_tax_cents).toBe(1364247);
    expect([r.provincial.basic_tax_cents, r.provincial.surtax_cents, r.provincial.health_premium_cents]).toEqual([601578, 6116, 75000]);
    expect(r.total).toBe(2046941);
  });
});

it('2026 tax agrees with the example CRA publishes', () => {
  // T4032-ON January 2026, "Example – Annual Pensionable Income Below YMPE" (retrieved 2026-12-13): $1,300 a week, $80 of
  // it to an RRSP, CPP 73.35 and EI 21.19 a week, × 52. CRA: federal $5,957.85; Ontario $2,664.26 + $600 premium.
  // CRA's bracket constants are whole dollars and its weekly figures are rounded, hence the dollar of tolerance.
  const r = ontario(2026, { employment_income_cents: 6760000, rrsp_deduction_cents: 416000 }, [381420, 0, 110188]);
  const near = (cents: number, cra: number): void => expect(Math.abs(cents - cra)).toBeLessThan(100);
  near(r.taxable, 6279884);
  near(r.federal.total_cents, 595785);
  near(r.provincial.basic_tax_cents, 266426);
  expect([r.provincial.surtax_cents, r.provincial.health_premium_cents]).toEqual([0, 60000]);
});

it('questions about 2025 have an answer', async () => {
  const h = await createHarness();
  expect(await h.call('list_potential_deductions')).toMatchObject({ tax_year: 2025, rules_data_status: 'verified', requires_user_input: [], medical_expense_threshold: { percent_of_net_income: 3 } });
  expect(await h.call('get_registered_room', { account_type: 'rrsp', tax_year: 2025 })).toMatchObject({ annual_limit_cents: 3249000, requires_user_input: ['cra_reported_room_cents'] });
});
