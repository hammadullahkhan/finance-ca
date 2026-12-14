/**
 * Two common questions the mortgage tools could not answer: what a HELOC costs and how long it takes to pay off, and
 * what the payment becomes when a mortgage is renewed over a new amortization. Figures are worked out by hand.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

interface Side {
  payoff_date: string | null;
  payments: number | null;
  months_to_payoff: number | null;
  total_interest_cents: number | null;
  payment_after_renewal_cents: number | null;
  negative_amortization: boolean;
  lump_sum_applied_cents: number | null;
  schedule: { interest_cents: number; balance_cents: number }[];
}
interface Projected {
  baseline: Side;
  scenario: Side;
  months_saved_vs_baseline: number | null;
}
const run = async (args: object): Promise<Projected> => (await h.call('project_mortgage', { schedule: 'full', ...args })) as Projected;

describe('a line of credit', () => {
  beforeEach(async () => {
    await h.call('upsert_account_facts', {
      account_id: 'heloc',
      create_account: { institution: 'TD', kind: 'line_of_credit' },
      facts: { balance_cents: -1200000, rate_percent: 6 },
    });
  });

  it('costs one month of interest when no payment is on file', async () => {
    // 12,000.00 × 6% ÷ 12 = 60.00
    const s = (await h.call('get_mortgage_summary', { account_id: 'heloc' })) as Record<string, unknown>;
    expect(s).toMatchObject({ kind: 'line_of_credit', payment_cents: -6000, next_payment_interest_cents: 6000, next_payment_principal_cents: 0, payoff_date: null, negative_amortization: false, requires_user_input: [] });
  });

  it('with a fixed monthly payment has an end', async () => {
    const p = await run({ account_id: 'heloc', payment_cents: 100000 });
    expect(p.baseline).toMatchObject({ payoff_date: null, payments: null, negative_amortization: false });
    // Month 1: 60.00 interest, 940.00 off the balance. Month 2: 11,060.00 × 0.5% = 55.30.
    expect(p.scenario.schedule.slice(0, 2)).toMatchObject([{ interest_cents: 6000, balance_cents: 1106000 }, { interest_cents: 5530, balance_cents: 1011530 }]);
    expect(p.scenario).toMatchObject({ payments: 13, months_to_payoff: 13 });
    const stored = (await h.call('upsert_account_facts', { account_id: 'heloc', facts: { payment_cents: 100000 } })) as { fields_updated: string[] };
    expect(stored.fields_updated).toEqual(['payment_cents']);
    expect(await h.call('get_mortgage_summary', { account_id: 'heloc' })).toMatchObject({ amortization_months_remaining: 13, total_interest_remaining_cents: p.scenario.total_interest_cents });
  });

  it('takes a lump sum and an extra on top of the interest', async () => {
    const lump = await run({ account_id: 'heloc', lump_sum_cents: 200000, lump_sum_date: '2026-12-20' });
    expect(lump.scenario).toMatchObject({ lump_sum_applied_cents: 200000, payoff_date: null, negative_amortization: false });
    expect(lump.scenario.schedule).toMatchObject([{ interest_cents: 6000, balance_cents: 1000000 }]);
    expect((await run({ account_id: 'heloc', extra_monthly_cents: 100000 })).scenario.payments).toBe(12);
  });

  it('a payment below the interest never ends; a renewal does not apply', async () => {
    expect((await run({ account_id: 'heloc', payment_cents: 5000 })).scenario).toMatchObject({ payoff_date: null, negative_amortization: true });
    expect(await h.callError('project_mortgage', { account_id: 'heloc', rate_at_renewal_percent: 5 })).toMatch(/line of credit: it has no renewal/);
  });

  it('a payment that starts today is not applied to months before it', async () => {
    await h.call('upsert_account_facts', { account_id: 'old-line', create_account: { institution: 'TD', kind: 'line_of_credit' }, facts: { balance_cents: -1200000, rate_percent: 6 }, as_of_date: '2026-10-05' });
    const s = (await run({ account_id: 'old-line', payment_cents: 100000 })).scenario;
    expect(s.schedule.slice(0, 3).map((r) => r.balance_cents)).toEqual([1200000, 1200000, 1106000]);
    expect(s.payments).toBe(13);
  });
});

describe('a mortgage', () => {
  const terms = { balance_cents: -40000000, rate_percent: 2, payment_frequency: 'monthly', payment_cents: 200000, term_end_date: '2026-12-15', compounding: 'monthly' };
  const create = (facts: object): Promise<unknown> => h.call('upsert_account_facts', { account_id: 'home', create_account: { institution: 'TD', kind: 'mortgage' }, facts });

  it('is renewed over a fresh amortization in the scenario only', async () => {
    await create(terms);
    const p = await run({ rate_at_renewal_percent: 6, amortization_months_at_renewal: 300 });
    // 400,000 at 0.5% a month over 300 payments: 400,000 × 0.005 ÷ (1 − 1.005^−300) = 2,577.21
    expect(p.scenario).toMatchObject({ payment_after_renewal_cents: 257721, payments: 300 });
    expect(p.baseline.payments).not.toBe(300);
    expect(p.baseline.payment_after_renewal_cents).toBeGreaterThan(257721);
    // Without a rate the current one stays: 400,000 at 2%/12 over 300 payments = 1,695.42.
    expect((await run({ amortization_months_at_renewal: 300 })).scenario.payment_after_renewal_cents).toBe(169542);
  });

  it('takes another regular payment until a renewal sets a new one', async () => {
    await create({ ...terms, term_end_date: '2027-12-01' });
    const p = await run({ payment_cents: 300000 });
    expect(p.months_saved_vs_baseline).toBeGreaterThan(0);
    expect(p.scenario.schedule[0]).toMatchObject({ payment_cents: 300000 });
    const r = await run({ payment_cents: 300000, rate_at_renewal_percent: 4 });
    expect(r.scenario.payment_after_renewal_cents).toBeLessThan(300000);
  });

  it('says what is missing instead of ignoring it', async () => {
    await create({ balance_cents: -40000000, rate_percent: 2, payment_frequency: 'monthly', payment_cents: 200000, prepayment_privilege_percent: 15 });
    expect(await h.callError('project_mortgage', { rate_at_renewal_percent: 5 })).toMatch(/term_end_date \(the renewal date\) is not on file/);
    expect(((await h.call('get_mortgage_summary')) as { notes: string[] }).notes.join(' ')).toMatch(/original_principal_cents is not on file: its yearly amount is unknown/);
  });

  it('splits the next payment into interest and principal', async () => {
    await create(terms);
    // 400,000 × 2% ÷ 12 = 666.67
    expect(await h.call('get_mortgage_summary')).toMatchObject({ next_payment_interest_cents: 66667, next_payment_principal_cents: 133333 });
  });
});
