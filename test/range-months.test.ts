/**
 * "What did I spend in November?" is asked by month, and models pass from: "2026-11". That was refused, which cost a
 * call. A range end may now be YYYY-MM or YYYY: `from` takes its first day, `to` its last, and answers echo the dates.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const CSV = '10/31/2026,FAKE GROCER,10.00,,990.00\n11/01/2026,FAKE GROCER,20.00,,970.00\n11/30/2026,FAKE GROCER,30.00,,940.00\n12/01/2026,FAKE GROCER,40.00,,900.00\n';

type Summary = { period: { from: string | null; to: string | null }; grand_total_cents: number };

describe('a range given as a month or a year', () => {
  it('a month is its first to its last day', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', CSV), bank: 'TD', format: 'chequing_csv' });
    const byMonth = (await h.call('get_spending_summary', { group_by: 'month', from: '2026-11', to: '2026-11' })) as Summary;
    expect(byMonth.period).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(byMonth.grand_total_cents).toBe(-5000);
    const byDays = (await h.call('get_spending_summary', { group_by: 'month', from: '2026-11-01', to: '2026-11-30' })) as Summary;
    expect(byMonth).toEqual(byDays);
    expect(((await h.call('query_transactions', { from: '2026-10', to: '2026-11' })) as { total_matching: number }).total_matching).toBe(3);
  });

  it('a year, February in a leap year, and December', async () => {
    const h = await createHarness();
    const period = async (from: string, to: string): Promise<Summary['period']> => ((await h.call('get_spending_summary', { group_by: 'month', from, to })) as Summary).period;
    expect(await period('2026', '2026')).toEqual({ from: '2026-01-01', to: '2026-12-31' });
    expect(await period('2028-02', '2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(await period('2027-02', '2027-02')).toEqual({ from: '2027-02-01', to: '2027-02-28' });
    expect(await period('2026-12', '2026-12')).toEqual({ from: '2026-12-01', to: '2026-12-31' });
    expect(await period('2026-11-15', '2026-12')).toEqual({ from: '2026-11-15', to: '2026-12-31' });
  });

  it('anything else is refused, saying what is accepted', async () => {
    const h = await createHarness();
    for (const bad of ['2026-13', '2026-1', '26-11', 'November', '2026-02-30']) {
      expect(await h.callError('get_spending_summary', { group_by: 'month', from: bad }), bad).toMatch(/YYYY-MM-DD, or YYYY-MM or YYYY for a whole month or year/);
    }
  });
});
