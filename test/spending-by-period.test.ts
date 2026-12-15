/**
 * "How has my spending changed year over year?" and "spending by quarter" needed group_by month and the model adding
 * twelve rows per year, per category. get_spending_summary now groups by quarter (labelled as get_cash_flow labels
 * them, 2026-Q1), year, and year with category. Charges fall in every month so each quarter boundary is crossed.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

// One $10 grocery charge on the 5th of each month of 2025 and 2026 (month m costs m dollars more), and one restaurant.
function csv(): string {
  let bal = 1_000_000;
  const lines: string[] = [];
  for (const y of [2025, 2026]) {
    for (let m = 1; m <= 12; m++) {
      const cents = 1000 + m * 100;
      bal -= cents;
      lines.push(`${String(m).padStart(2, '0')}/05/${y},FAKE GROCER,${(cents / 100).toFixed(2)},,${(bal / 100).toFixed(2)}`);
    }
  }
  bal -= 5000;
  lines.push(`12/06/2026,SAMPLE BISTRO,50.00,,${(bal / 100).toFixed(2)}`);
  return lines.join('\n') + '\n';
}

type Rows = { rows: Record<string, string | number>[]; grand_total_cents: number };

const monthCost = (m: number): number => -(1000 + m * 100);
const quarterCost = (q: number): number => [1, 2, 3].reduce((s, i) => s + monthCost((q - 1) * 3 + i), 0);

describe('get_spending_summary by quarter and year', () => {
  it('quarters are labelled like get_cash_flow and hold their three months', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv()), bank: 'TD', format: 'chequing_csv' });
    const q = (await h.call('get_spending_summary', { from: '2026', to: '2026', group_by: 'quarter' })) as Rows;
    expect(q.rows.map((r) => [r['quarter'], r['total_cents']])).toEqual([
      ['2026-Q1', quarterCost(1)],
      ['2026-Q2', quarterCost(2)],
      ['2026-Q3', quarterCost(3)],
      ['2026-Q4', quarterCost(4) - 5000],
    ]);
    const cash = (await h.call('get_cash_flow', { from: '2026', to: '2026', granularity: 'quarter' })) as { periods: { period: string }[] };
    expect(cash.periods.map((p) => p.period)).toEqual(q.rows.map((r) => r['quarter']));
  });

  it('years, and years by category, in date order', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv()), bank: 'TD', format: 'chequing_csv' });
    const year = [1, 2, 3, 4].reduce((s, q) => s + quarterCost(q), 0);
    const y = (await h.call('get_spending_summary', { group_by: 'year' })) as Rows;
    expect(y.rows.map((r) => [r['year'], r['total_cents']])).toEqual([
      ['2025', year],
      ['2026', year - 5000],
    ]);
    const yc = (await h.call('get_spending_summary', { group_by: 'year_category' })) as Rows;
    expect(yc.rows.map((r) => r['year'])).toEqual(['2025', '2026', '2026']);
    expect(yc.rows.filter((r) => r['year'] === '2026').map((r) => r['total_cents'])).toEqual([year, -5000]);
    expect(yc.grand_total_cents).toBe(2 * year - 5000);
  });
});
