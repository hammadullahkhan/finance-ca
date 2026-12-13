/**
 * The real 2026 rules data (src/rules/data/2026.json). These tests name the
 * tax year on purpose: when the file is corrected, they fail loudly instead
 * of drifting (doc 05 §6). Sources: the canada.ca pages listed in the file.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadRules, rulesMeta } from '../src/rules/loader.js';
import { RulesDataSchema } from '../src/rules/schema.js';
import { estimate, payrollRelief } from '../src/rules/tax.js';

const registry = loadRules(join(import.meta.dirname, '..', 'src', 'rules', 'data'));
const data = registry.get(2026);

describe('rules data 2026', () => {
  it('loads cleanly, verified, every figure page on canada.ca', () => {
    expect(registry.problems).toEqual([]);
    expect(rulesMeta(registry, 2026)).toMatchObject({ rules_data_status: 'verified', rules_data_problems: [] });
    expect(data?.sources.length).toBeGreaterThan(0);
    for (const s of [...(data?.sources ?? []), ...(data?.deductions ?? [])]) expect(s.url).toMatch(/^https:\/\/www\.canada\.ca\//);
  });

  it('RRSP: the 2025-year contribution deadline is CRA\'s published March 2, 2026, not day 60 (a Sunday)', () => {
    // https://www.canada.ca/en/revenue-agency/services/tax/individuals/topics/important-dates-individuals.html (retrieved 2026-12-10)
    expect(data?.registered.rrsp?.prior_year_contribution_deadline).toBe('2026-03-02');
    expect(registry.get(2027)?.registered.rrsp?.prior_year_contribution_deadline).toBe('2027-03-01');
    const raw = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'src', 'rules', 'data', '2026.json'), 'utf8')) as { registered: { rrsp: Record<string, unknown> } };
    raw.registered.rrsp['prior_year_contribution_deadline'] = '2027-03-01'; // the wrong year's deadline
    expect(RulesDataSchema.safeParse(raw).success).toBe(false);
  });

  it('worked example: $100,000 employment income, Ontario, 2026', () => {
    // Federal (tax-rates-brackets/current-year.html; indexed amounts page):
    //   58,523 × 14% + 41,477 × 20.5% = 16,696.01; credits (16,452 + 1,501) × 14% = 2,513.42 → 14,182.59
    // Ontario (same brackets page; T4127 123rd ed. Tables 8.1–8.2):
    //   53,891 × 5.05% + 46,109 × 9.15% = 6,940.47; credit 12,989 × 5.05% = 655.94 → 6,284.53
    //   surtax 20% × (6,284.53 − 5,818) = 93.31; health premium on 100,000 = min(750, 600 + 25% × 28,000) = 750
    const fed = data?.tax.federal;
    const on = data?.tax.provincial['ON'];
    if (!fed || !on) throw new Error('2026 federal/ON tax data missing');
    const r = estimate(fed, on, { employment_income_cents: 10000000, other_income_cents: 0, rrsp_deduction_cents: 0, additional_credit_amounts_cents: 0 });
    expect(r.federal.basic_tax_cents).toBe(1418259);
    expect([r.provincial.basic_tax_cents, r.provincial.surtax_cents, r.provincial.health_premium_cents]).toEqual([628453, 9331, 75000]);
    expect(r.total).toBe(2131043);
  });

  it('the same salary with the CPP, CPP2 and EI an employee pays on it', () => {
    // T4127 2026: K2 credits base CPP, C × (0.0495/0.0595), and EI; F5 deducts C × (0.0100/0.0595) + C2 (Tables 8.24–8.28:
    // maximums 4,230.45, 416.00 and 1,123.07). Enhanced CPP 711.00 + 416.00 = 1,127.00 → taxable 98,873.00.
    // Federal: 58,523 × 14% + 40,350 × 20.5% = 16,464.97; credits (16,452 + 1,501 + 3,519.45 + 1,123.07) × 14% = 3,163.37 → 13,301.60
    // Ontario: 53,891 × 5.05% + 44,982 × 9.15% = 6,837.35; credits (12,989 + 4,642.52) × 5.05% = 890.39 → 5,946.96
    //   surtax 20% × (5,946.96 − 5,818) = 25.79; health premium 750
    const fed = data?.tax.federal;
    const on = data?.tax.provincial['ON'];
    const payroll = data?.tax.payroll;
    if (!fed || !on || !payroll) throw new Error('2026 tax data missing');
    const relief = payrollRelief(payroll, 423045, 41600, 112307);
    expect(relief).toEqual({ deduction_cents: 112700, credit_base_cents: 464252, over_maximum_cents: 0 });
    const r = estimate(fed, on, { employment_income_cents: 10000000, other_income_cents: 0, rrsp_deduction_cents: 0, additional_credit_amounts_cents: 0, cpp_deduction_cents: relief.deduction_cents, cpp_ei_credit_base_cents: relief.credit_base_cents });
    expect(r.taxable).toBe(9887300);
    expect(r.federal.basic_tax_cents).toBe(1330160);
    expect([r.provincial.basic_tax_cents, r.provincial.surtax_cents, r.provincial.health_premium_cents]).toEqual([594696, 2579, 75000]);
    expect(r.total).toBe(2002435);
    // Two employers each take CPP from zero: what is over the maximum is neither a credit nor a deduction.
    expect(payrollRelief(payroll, 523045, 41600, 112307)).toEqual({ ...relief, over_maximum_cents: 100000 });
  });
});
