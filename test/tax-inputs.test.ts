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

  it('reports an RRSP deduction larger than income as applied and unused', async () => {
    const h = await createHarness();
    const r = (await h.call('estimate_tax', { employment_income_cents: 1000000, rrsp_deduction_cents: 5000000 })) as Record<string, number>;
    expect(r).toMatchObject({ taxable_income_cents: 0, rrsp_deduction_applied_cents: 1000000, rrsp_deduction_unused_cents: 4000000 });
    const fits = (await h.call('estimate_tax', { employment_income_cents: 8000000, rrsp_deduction_cents: 500000 })) as Record<string, number>;
    expect(fits).toMatchObject({ rrsp_deduction_applied_cents: 500000, rrsp_deduction_unused_cents: 0 });
  });
});
