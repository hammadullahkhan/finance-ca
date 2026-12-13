/** Mortgage projections and recurring charges that read wrong (review of 2026-12-13). All data invented. */
import { describe, expect, it } from 'vitest';
import { project, scheduledPayment, type Frequency, type MortgageTerms } from '../src/mortgage/engine.js';
import { detectRecurring, type RecurringTxn } from '../src/analysis/recurring.js';
import { addDays, addMonths } from '../src/ingest/dates.js';
import { createHarness } from './helpers/harness.js';

const terms = (frequency: Frequency, o: Partial<MortgageTerms> = {}): MortgageTerms => ({
  balance_cents: 50000000,
  balance_as_of: '2026-01-01',
  rate_percent: 5,
  compounding: 'semi_annual',
  frequency,
  payment_cents: scheduledPayment(50000000, 5, 'semi_annual', frequency, 300),
  term_end_date: '2031-01-01',
  ...o,
});

describe('mortgage projection', () => {
  it.each(['monthly', 'semi_monthly', 'biweekly', 'accelerated_biweekly', 'weekly', 'accelerated_weekly'] as const)(
    'renewing at the same rate leaves a %s payment and payoff where they were',
    (frequency) => {
      const t = terms(frequency);
      const base = project(t);
      const same = project(t, { rate_at_renewal_percent: 5, renewal_amortization_end: base.payoff_date ?? undefined });
      // The last payment is a partial one, so spreading it changes each payment by well under 1%.
      expect(Math.abs((same.payment_after_renewal_cents ?? 0) - t.payment_cents) / t.payment_cents).toBeLessThan(0.005);
      expect(Math.abs((same.months_to_payoff ?? 0) - (base.months_to_payoff ?? 0))).toBeLessThanOrEqual(1);
    },
  );

  it('a loan never paid off has no total interest, whatever is added to the payment', () => {
    // 5% on 500,000.00 is about 2,062 of interest a month: 1,000 plus 500 extra never clears it.
    const p = project(terms('monthly', { payment_cents: 100000 }), { extra_monthly_cents: 50000 });
    expect(p).toMatchObject({ payoff_date: null, total_interest_cents: null, negative_amortization: true });
    // A lump sum still to come can turn it around, so the projection reaches it.
    const lump = project(terms('monthly', { payment_cents: 200000 }), { lump_sum_cents: 10000000, lump_sum_date: '2026-06-01' });
    expect(lump).toMatchObject({ negative_amortization: false, lump_sum_applied_cents: 10000000 });
    expect(lump.payoff_date).not.toBeNull();
  });

  it('says when the term on file is over, and what the schedule leaves owing today', async () => {
    const h = await createHarness();
    const facts = { original_principal_cents: 50000000, term_start_date: '2021-01-01', term_end_date: '2026-01-01', rate_percent: 5, payment_frequency: 'monthly', amortization_months: 300 };
    await h.call('upsert_account_facts', { account_id: 'home', create_account: { institution: 'TD', kind: 'mortgage' }, facts });
    const r = (await h.call('get_mortgage_summary')) as { notes: string[]; current_balance_cents: number; scheduled_balance_today_cents: number };
    expect(r.notes.join(' ')).toMatch(/term on file ended 2026-01-01/);
    // 71 payments from 2021-02-01 to 2026-12-01.
    const expected = project(terms('monthly', { balance_as_of: '2021-01-01' })).schedule[70];
    expect(expected?.date).toBe('2026-12-01');
    expect(r.scheduled_balance_today_cents).toBe(-(expected?.balance_cents ?? 0));
  });
});

describe('recurring cadences', () => {
  const series = (dates: string[], cents = -5000): RecurringTxn[] =>
    dates.map((d, i) => ({ id: `t${String(i).padStart(3, '0')}`, account_id: 'a', txn_date: d, amount_cents: cents, raw_description: 'SAMPLE', merchant: 'Sample', category: null }));
  const detect = (dates: string[]): { cadence: string; annualized_cost_cents: number }[] => detectRecurring(series(dates), { minOccurrences: 3, dataEnd: new Map([['a', dates.at(-1) ?? '']]) });
  const times = (n: number, f: (i: number) => string): string[] => Array.from({ length: n }, (_, i) => f(i));

  it.each([
    ['semi_monthly', 24, times(12, (i) => `2026-${String(Math.floor(i / 2) + 1).padStart(2, '0')}-${i % 2 === 0 ? '01' : '16'}`)],
    ['biweekly', 26, times(12, (i) => addDays('2026-01-02', i * 14))],
    ['bimonthly', 6, times(6, (i) => addMonths('2026-01-15', i * 2))],
    ['semi_annual', 2, times(4, (i) => addMonths('2025-01-15', i * 6))],
    ['monthly', 12, times(6, (i) => addMonths('2026-01-31', i))],
  ])('%s: %i payments a year', (cadence, perYear, dates) => {
    expect(detect(dates)).toMatchObject([{ cadence, annualized_cost_cents: -5000 * perYear }]);
  });

  it('two policies billed the same day by one company are two charges', () => {
    const months = times(6, (i) => addMonths('2026-01-15', i));
    const both = [...series(months, -5000), ...series(months, -8000).map((t) => ({ ...t, id: `u${t.id}` }))];
    const end = new Map([['a', '2026-06-20']]);
    const found = detectRecurring(both, { minOccurrences: 3, dataEnd: end });
    expect(found.map((s) => [s.cadence, s.typical_amount_cents, s.occurrences])).toEqual([['monthly', -8000, 6], ['monthly', -5000, 6]]);
    // One extra purchase on a billing day does not split the bill or replace it, even over a price change.
    const bill = [...series(months.slice(0, 2), -5000), ...series(months.slice(2), -6000).map((t) => ({ ...t, id: `u${t.id}` }))];
    const extra = { ...series(['2026-03-15'], -20000)[0], id: 'a-first' } as RecurringTxn;
    expect(detectRecurring([...bill, extra], { minOccurrences: 3, dataEnd: end })).toMatchObject([{ occurrences: 6, typical_amount_cents: -6000, amount_changes: [{ from_cents: -5000, to_cents: -6000 }] }]);
  });

  it('names the intervals the window is too short to show', async () => {
    const h = await createHarness();
    expect(await h.call('get_recurring_charges')).toMatchObject({ cadences_outside_window: ['semi_annual', 'annual'] });
    expect(await h.call('get_recurring_charges', { lookback_months: 36 })).toMatchObject({ cadences_outside_window: [] });
  });

  it('a monthly charge with statements missing in between is monthly, not every two months', () => {
    const dates = ['2025-01-17', '2025-03-17', '2025-04-17', '2025-06-17'];
    const holes = new Map([['a', [{ from: '2025-02-12', to: '2025-03-11' }, { from: '2025-05-12', to: '2025-06-11' }]]]);
    const end = new Map([['a', '2025-06-28']]);
    expect(detectRecurring(series(dates), { minOccurrences: 3, dataEnd: end, holes })).toMatchObject([{ cadence: 'monthly', annualized_cost_cents: -60000 }]);
    // Two visits a week apart are no weekly charge.
    expect(detectRecurring(series(['2025-01-17', '2025-03-18', '2025-03-25']), { minOccurrences: 3, dataEnd: end, holes })).toEqual([]);
    // Seen only across missing statements, the interval is unknown.
    const all = new Map([['a', [{ from: '2025-02-12', to: '2025-03-11' }, { from: '2025-04-12', to: '2025-05-11' }]]]);
    expect(detectRecurring(series(['2025-01-17', '2025-03-17', '2025-05-17']), { minOccurrences: 3, dataEnd: end, holes: all })).toEqual([]);
  });
});
