/**
 * get_spending_summary grouped by merchant returned every merchant: 269 KB for
 * 3,000 of them. It now returns at most `limit` groups, the largest, and sums
 * the rest in `other`, so the grand total is still complete.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

type Summary = {
  rows: { merchant?: string; month?: string; total_cents: number }[];
  rows_total: number;
  truncated: boolean;
  other: { group_count: number; txn_count: number; total_cents: number } | null;
  grand_total_cents: number;
};

async function harness(): Promise<Awaited<ReturnType<typeof createHarness>>> {
  const h = await createHarness();
  // Merchant i spends i dollars, once, on day i of November.
  let bal = 100000;
  const lines: string[] = [];
  for (let i = 1; i <= 12; i++) {
    bal -= i;
    lines.push(`11/${String(i).padStart(2, '0')}/2026,SHOP ${String(i).padStart(2, '0')},${i}.00,,${bal.toFixed(2)}`);
  }
  await h.call('ingest_statement', { path: h.putStatement('td.csv', lines.join('\n') + '\n'), bank: 'TD', format: 'chequing_csv' });
  return h;
}

describe('get_spending_summary limit', () => {
  it('keeps the largest groups and sums the rest in other', async () => {
    const h = await harness();
    const all = (await h.call('get_spending_summary', { group_by: 'merchant' })) as Summary;
    const cut = (await h.call('get_spending_summary', { group_by: 'merchant', limit: 3 })) as Summary;
    expect(all).toMatchObject({ rows_total: 12, truncated: false, other: null });
    expect(cut.rows.map((r) => r.total_cents)).toEqual([-1200, -1100, -1000]);
    expect(cut).toMatchObject({ rows_total: 12, truncated: true, other: { group_count: 9, txn_count: 9, total_cents: -4500 }, grand_total_cents: all.grand_total_cents });
    expect(cut.rows.reduce((s, r) => s + r.total_cents, 0) + (cut.other?.total_cents ?? 0)).toBe(cut.grand_total_cents);
  });

  it('a month grouping keeps month order among the kept rows', async () => {
    const h = await harness();
    await h.call('ingest_statement', { path: h.putStatement('dec.csv', '12/01/2026,BIG,500.00,,99422.00\n12/02/2026,BIG2,1.00,,99421.00\n'), bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('get_spending_summary', { group_by: 'month', limit: 2 })) as Summary;
    expect(r.rows.map((x) => x.month)).toEqual(['2026-11', '2026-12']);
    expect(r.truncated).toBe(false);
  });
});
