/**
 * estimate_tax input edges: a code that is not a province is refused rather
 * than reported as missing rules data, and an RRSP deduction larger than
 * income says how much was applied and how much is left (CRA carries it
 * forward) instead of capping silently.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

describe('estimate_tax inputs', () => {
  it('refuses a code that is not a province or territory', async () => {
    const h = await createHarness();
    expect(await h.callError('estimate_tax', { province: 'zz', employment_income_cents: 8000000 })).toMatch(
      /^province ZZ is not a Canadian province or territory code; one of AB, BC, .*YT$/,
    );
  });

  it('accepts a lower-case province', async () => {
    const h = await createHarness();
    const r = (await h.call('estimate_tax', { province: 'on', employment_income_cents: 8000000 })) as { province: string };
    expect(r.province).toBe('ON');
  });

  it('takes pension plan contributions and union dues off income, as the same amount of RRSP deduction would', async () => {
    // Lines 20700 (RPP, T4 box 20) and 21200 (union dues, box 44) come off income as line 20800 (RRSP) does.
    const h = await createHarness();
    const base = { tax_year: 2026, employment_income_cents: 8000000 };
    const plain = (await h.call('estimate_tax', base)) as Record<string, number>;
    const dues = (await h.call('estimate_tax', { ...base, other_deductions_cents: 300000 })) as Record<string, number>;
    const rrsp = (await h.call('estimate_tax', { ...base, rrsp_deduction_cents: 300000 })) as Record<string, number>;
    expect(dues['taxable_income_cents']).toBe((plain['taxable_income_cents'] ?? 0) - 300000);
    expect(dues['total_tax_cents']).toBe(rrsp['total_tax_cents']);
    // The RRSP deduction then has less income to come off.
    const both = (await h.call('estimate_tax', { tax_year: 2026, employment_income_cents: 1000000, other_deductions_cents: 400000, rrsp_deduction_cents: 1000000 })) as Record<string, number>;
    expect(both).toMatchObject({ taxable_income_cents: 0, rrsp_deduction_applied_cents: 600000, rrsp_deduction_unused_cents: 400000 });
  });

  it('reports an RRSP deduction larger than income as applied and unused', async () => {
    const h = await createHarness();
    const r = (await h.call('estimate_tax', { employment_income_cents: 1000000, rrsp_deduction_cents: 5000000 })) as Record<string, number>;
    expect(r).toMatchObject({ taxable_income_cents: 0, rrsp_deduction_applied_cents: 1000000, rrsp_deduction_unused_cents: 4000000 });
    const fits = (await h.call('estimate_tax', { employment_income_cents: 8000000, rrsp_deduction_cents: 500000 })) as Record<string, number>;
    expect(fits).toMatchObject({ rrsp_deduction_applied_cents: 500000, rrsp_deduction_unused_cents: 0 });
  });
});
