/**
 * A month a statement only touches is not a month it covers: a card cycle that
 * ends on the 10th leaves the rest of the month out, and a total for that month
 * must say so (doc 02, coverage_warning). All data invented.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface Warning { codes: string[]; message: string; uncovered_days: { account_id: string; days: { from: string; to: string }[] }[]; missing_months: unknown[] }
type Line = [date: string, cents: number];
async function card(h: Harness, name: string, owedBefore: number, lines: Line[]): Promise<void> {
  let owed = owedBefore;
  const f = (c: number): string => (c / 100).toFixed(2);
  const csv = lines.map(([d, c]) => `${d},SAMPLE SHOP ${d.slice(8)},${c < 0 ? f(-c) : ''},${c > 0 ? f(c) : ''},${f((owed -= c))}\n`).reverse().join('');
  expect(await h.call('ingest_statement', { path: h.putStatement(name, csv), bank: 'TD', format: 'credit_card_csv' })).toMatchObject({ status: 'ok' });
}
const warn = async (h: Harness, from: string, to: string): Promise<Warning | null> =>
  ((await h.call('get_spending_summary', { group_by: 'month', from, to })) as { coverage_warning: Warning | null }).coverage_warning;
const ID = 'td-credit-card';
const CYCLE: Line[] = [['2026-10-12', -1000], ['2026-10-25', -2000], ['2026-11-10', -3000]];

describe('months a statement covers only in part', () => {
  it('names the days after the last statement and before the first', async () => {
    const h = await createHarness();
    await card(h, 'a.csv', 0, CYCLE);
    const nov = await warn(h, '2026-11-01', '2026-11-30');
    expect(nov).toMatchObject({ codes: ['partial_months'], missing_months: [], uncovered_days: [{ account_id: ID, days: [{ from: '2026-11-11', to: '2026-11-30' }] }] });
    expect(nov?.message).toContain('2026-11-11');
    expect(await warn(h, '2026-10-01', '2026-10-31')).toMatchObject({ uncovered_days: [{ days: [{ from: '2026-10-01', to: '2026-10-11' }] }] });
    // Days the statement does cover raise nothing, and a whole missing month stays a missing month.
    expect(await warn(h, '2026-10-12', '2026-11-10')).toBeNull();
    expect(await warn(h, '2026-09-01', '2026-11-10')).toMatchObject({ codes: ['missing_months', 'partial_months'], missing_months: [{ months: ['2026-09'] }], uncovered_days: [{ days: [{ from: '2026-10-01', to: '2026-10-11' }] }] });
    expect(await h.call('get_coverage_gaps', { from: '2026-11-01', to: '2026-11-30' })).toMatchObject({ gaps: [{ account_id: ID, missing_months: [], uncovered_days: [{ from: '2026-11-11', to: '2026-11-30' }] }] });
  });

  it('a few quiet days at the end of an export are not a gap, nor are days outside the life of the account or after today', async () => {
    const h = await createHarness({}, { clock: () => '2026-11-14T12:00:00.000Z' });
    await card(h, 'a.csv', 0, CYCLE);
    expect(await warn(h, '2026-10-12', '2026-11-30')).toBeNull();
    const later = await createHarness();
    await card(later, 'a.csv', 0, CYCLE);
    await later.call('upsert_account_facts', { account_id: ID, facts: { opened_date: '2026-10-08', closed_date: '2026-11-12' } });
    expect(await warn(later, '2026-10-01', '2026-11-30')).toBeNull();
  });

  it('a missed cycle between two statements shows even when the card was at zero on both sides', async () => {
    const h = await createHarness();
    await card(h, 'a.csv', 0, [['2026-06-23', -1000], ['2026-07-20', 1000]]);
    await card(h, 'b.csv', 0, [['2026-08-24', -1000], ['2026-09-20', -1000]]);
    expect(await warn(h, '2026-07-01', '2026-08-31')).toMatchObject({ codes: ['partial_months'], uncovered_days: [{ days: [{ from: '2026-07-21', to: '2026-08-23' }] }] });
    // A balance that carries on proves nothing was missed; the same days then raise nothing.
    const g = await createHarness();
    await card(g, 'a.csv', 5000, [['2026-06-23', -1000], ['2026-07-20', 1000]]);
    await card(g, 'b.csv', 5000, [['2026-08-24', -1000], ['2026-09-20', -1000]]);
    expect(await warn(g, '2026-07-01', '2026-08-31')).toBeNull();
  });
});
