/**
 * "How much did I spend at Costco this year?" needs a total for one merchant.
 * Before get_spending_summary took merchant_contains, the model had to find the
 * merchant among the top rows of group_by merchant (several spellings, or lost
 * in `other`) or add up query_transactions rows. The text matches as it does in
 * query_transactions, and never a redacted row.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const CSV =
  '11/01/2026,COSTCO WHOLESALE #123,100.00,,900.00\n' +
  '11/05/2026,COSTCO GAS #123,50.00,,850.00\n' +
  '11/08/2026,COSTCO WHOLESALE #123,,20.00,870.00\n' +
  '11/10/2026,FAKE GROCER,40.00,,830.00\n' +
  '11/12/2026,REXALL #123 TORONTO ON,25.00,,805.00\n' +
  '11/13/2026,REXALL #123 TORONTO ON,,5.00,810.00\n';

type Summary = {
  rows: { merchant?: string; category?: string; total_cents: number; txn_count: number }[];
  grand_total_cents: number;
  refunds_not_counted: { total_cents: number; txn_count: number } | null;
  rows_not_searched?: { count: number; reason: string };
};

async function harness(settings?: Record<string, unknown>): Promise<Awaited<ReturnType<typeof createHarness>>> {
  const h = await createHarness(settings as never);
  await h.call('ingest_statement', { path: h.putStatement('td.csv', CSV), bank: 'TD', format: 'chequing_csv' });
  return h;
}

describe('get_spending_summary merchant_contains', () => {
  it('totals every spelling of one merchant, with its refund set apart', async () => {
    const h = await harness();
    const s = (await h.call('get_spending_summary', { group_by: 'month', merchant_contains: 'costco' })) as Summary;
    expect(s.grand_total_cents).toBe(-15000);
    expect(s.rows).toEqual([expect.objectContaining({ total_cents: -15000, txn_count: 2 })]);
    expect(s.refunds_not_counted).toMatchObject({ total_cents: 2000, txn_count: 1 });
    const net = (await h.call('get_spending_summary', { group_by: 'month', merchant_contains: 'costco', direction: 'both' })) as Summary;
    expect(net.grand_total_cents).toBe(-13000);
  });

  it('matches without spaces or punctuation, as query_transactions does', async () => {
    const h = await harness();
    const s = (await h.call('get_spending_summary', { group_by: 'merchant', merchant_contains: 'costcowholesale' })) as Summary;
    expect(s.grand_total_cents).toBe(-10000);
    const q = (await h.call('query_transactions', { merchant_contains: 'costcowholesale', direction: 'out' })) as { total_matching: number };
    expect(q.total_matching).toBe(1);
  });

  it('a merchant outside the top rows still gets its whole total', async () => {
    const h = await harness();
    const top = (await h.call('get_spending_summary', { group_by: 'merchant', limit: 1 })) as Summary;
    expect(top.rows.some((r) => /grocer/i.test(r.merchant ?? ''))).toBe(false);
    const s = (await h.call('get_spending_summary', { group_by: 'merchant', merchant_contains: 'grocer' })) as Summary;
    expect(s.grand_total_cents).toBe(-4000);
  });

  it('never matches a health row, and counts the ones it did not search over its own filters only', async () => {
    const h = await harness();
    const rexall = (await h.call('get_spending_summary', { group_by: 'category', merchant_contains: 'rexall' })) as Summary;
    const other = (await h.call('get_spending_summary', { group_by: 'category', merchant_contains: 'zzz' })) as Summary;
    expect(rexall).toMatchObject({ grand_total_cents: 0, rows: [], rows_not_searched: { count: 1 } }); // money out only
    expect(rexall.refunds_not_counted).toMatchObject({ total_cents: 0, txn_count: 0 });
    expect(other.rows_not_searched).toEqual(rexall.rows_not_searched);
    const both = (await h.call('get_spending_summary', { group_by: 'category', merchant_contains: 'zzz', direction: 'both' })) as Summary;
    expect(both.rows_not_searched?.count).toBe(2);
    const shown = (await h.call('get_spending_summary', { group_by: 'merchant', merchant_contains: 'rexall', include_sensitive_detail: true })) as Summary;
    expect(shown.grand_total_cents).toBe(-2500);
    expect(shown.rows_not_searched).toBeUndefined();
  });

  it('matches nothing when every merchant is redacted', async () => {
    const h = await harness({ redact_merchants: true });
    const s = (await h.call('get_spending_summary', { group_by: 'month', merchant_contains: 'costco' })) as Summary;
    expect(s).toMatchObject({ grand_total_cents: 0, rows_not_searched: { count: 4 } });
    expect(s.rows_not_searched?.reason).toMatch(/redact_merchants/);
  });

  it('is absent without a text filter', async () => {
    const h = await harness();
    expect(((await h.call('get_spending_summary', { group_by: 'month' })) as Summary).rows_not_searched).toBeUndefined();
  });
});
