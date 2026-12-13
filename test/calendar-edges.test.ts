/**
 * Calendar edges end to end: a chequing export from mid-December 2027 to
 * mid-March 2028 (a leap year) with a charge on the last day of each month.
 * Month-end balances land on Dec 31, Jan 31 and Feb 29; cash flow splits at
 * the year and quarter; coverage has no gap across the year; the monthly
 * charge on the 31st/29th is recognised as monthly.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const ROWS: [string, string, number][] = [
  ['12/15/2027', 'PAYROLL SAMPLE EMPLOYER', 200000],
  ['12/31/2027', 'SAMPLE GYM MONTHLY', -4500],
  ['01/15/2028', 'PAYROLL SAMPLE EMPLOYER', 200000],
  ['01/31/2028', 'SAMPLE GYM MONTHLY', -4500],
  ['02/15/2028', 'PAYROLL SAMPLE EMPLOYER', 200000],
  ['02/29/2028', 'SAMPLE GYM MONTHLY', -4500],
  ['03/10/2028', 'SAMPLE BOOKSTORE', -2000],
];

function csv(opening: number): string {
  let bal = opening;
  const f = (c: number): string => (Math.abs(c) / 100).toFixed(2);
  return ROWS.map(([d, desc, c]) => {
    bal += c;
    return `${d},${desc},${c < 0 ? f(c) : ''},${c > 0 ? f(c) : ''},${f(bal)}`;
  }).join('\n') + '\n';
}

describe('calendar edges (year boundary, leap February, month ends)', () => {
  it('balances, cash flow, coverage and recurring', async () => {
    const h = await createHarness({}, { clock: () => '2028-03-20T00:00:00.000Z' });
    const r = (await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', csv(100000)), bank: 'TD', format: 'chequing_csv' })) as { status: string; balance_reconciles: boolean };
    expect(r).toMatchObject({ status: 'ok', balance_reconciles: true });

    const hist = (await h.call('get_balance_history', { account_id: 'td-chequing' })) as { balances: { date: string; balance_cents: number; source: string }[] };
    expect(hist.balances.map((b) => [b.date, b.balance_cents, b.source])).toEqual([
      ['2027-12-31', 295500, 'statement_month_end'],
      ['2028-01-31', 491000, 'statement_month_end'],
      ['2028-02-29', 686500, 'statement_month_end'],
      ['2028-03-10', 684500, 'statement'],
    ]);

    const range = { from: '2027-12-01', to: '2028-03-31' };
    const q = (await h.call('get_cash_flow', { ...range, granularity: 'quarter' })) as { periods: { period: string; net_cents: number }[] };
    expect(q.periods.map((p) => [p.period, p.net_cents])).toEqual([
      ['2027-Q4', 195500],
      ['2028-Q1', 389000],
    ]);
    const y = (await h.call('get_cash_flow', { ...range, granularity: 'year' })) as { periods: { period: string }[] };
    expect(y.periods.map((p) => p.period)).toEqual(['2027', '2028']);

    expect(await h.call('get_coverage_gaps', range)).toMatchObject({
      gaps: [{ missing_months: [], uncovered_days: [{ from: '2027-12-01', to: '2027-12-14' }, { from: '2028-03-11', to: '2028-03-20' }] }],
    });

    // Dec 31, Jan 31, Feb 29: gaps of 31 and 29 days are one monthly cadence.
    const rec = (await h.call('get_recurring_charges', {})) as { recurring: { merchant: string; cadence: string; occurrences: number }[] };
    expect(rec.recurring.map((c) => [c.merchant.toUpperCase(), c.cadence, c.occurrences])).toEqual([['SAMPLE GYM MONTHLY', 'monthly', 3]]);
  });
});
