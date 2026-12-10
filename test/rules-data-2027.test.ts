/**
 * The real 2027 rules data (src/rules/data/2027.json). These tests name the
 * tax year on purpose: when the file is corrected, they fail loudly instead
 * of drifting (doc 05 §6). Sources: the canada.ca pages listed in the file.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRules, rulesMeta } from '../src/rules/loader.js';
import { estimate } from '../src/rules/tax.js';

const registry = loadRules(join(import.meta.dirname, '..', 'src', 'rules', 'data'));
const data = registry.get(2027);

describe('rules data 2027', () => {
  it('loads cleanly, verified, every figure page on canada.ca', () => {
    expect(registry.problems).toEqual([]);
    expect(rulesMeta(registry, 2027)).toMatchObject({ rules_data_status: 'verified', rules_data_problems: [] });
    for (const s of [...(data?.sources ?? []), ...(data?.deductions ?? [])]) expect(s.url).toMatch(/^https:\/\/www\.canada\.ca\//);
  });

  it('registered limits and Additional CESG bands for 2027', () => {
    // mp-rrsp-dpsp-tfsa-limits-ympe.html: RRSP dollar limit $35,390, TFSA $7,500.
    // ESDC user guide: A-CESG bands = first two federal bracket thresholds of the year ($60,044, $120,088).
    expect(data?.registered.rrsp?.dollar_limit_cents).toBe(3539000);
    expect(data?.registered.tfsa?.annual_limit_cents).toBe(750000);
    expect(data?.registered.resp?.additional_cesg.map((t) => t.max_family_income_cents)).toEqual(
      data?.tax.federal?.brackets.slice(0, 2).map((b) => b.up_to_cents),
    );
  });

  it('worked example: $100,000 employment income, Ontario, 2027', () => {
    // Federal (indexation page, 2027 column; T4127 124th ed. Table 8.1):
    //   60,044 × 14% + 39,956 × 20.5% = 16,597.14; credits (16,879 + 1,540) × 14% = 2,578.66 → 14,018.48
    // Ontario (T4127 124th ed. Tables 8.1–8.2, Step 5):
    //   55,023 × 5.05% + 44,977 × 9.15% = 6,894.06; credit 13,261 × 5.05% = 669.68 → 6,224.38
    //   surtax 20% × (6,224.38 − 5,940) = 56.88; health premium on 100,000 = min(750, 600 + 25% × 28,000) = 750
    const fed = data?.tax.federal;
    const on = data?.tax.provincial['ON'];
    if (!fed || !on) throw new Error('2027 federal/ON tax data missing');
    const r = estimate(fed, on, { employment_income_cents: 10000000, other_income_cents: 0, rrsp_deduction_cents: 0, additional_credit_amounts_cents: 0 });
    expect(r.federal.basic_tax_cents).toBe(1401848);
    expect([r.provincial.basic_tax_cents, r.provincial.surtax_cents, r.provincial.health_premium_cents]).toEqual([622438, 5688, 75000]);
    expect(r.total).toBe(2104974);
  });
});
