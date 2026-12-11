/**
 * Doc 06 §3.1: a sensitive sub-category is reported under its parent unless
 * include_sensitive_detail is true, so a filter naming it is refused (its
 * matches would reveal which rows are, say, Pharmacy). The parent may be named.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

describe('category filters and sensitive categories', () => {
  it('refuses a sensitive sub-category filter without include_sensitive_detail', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('a.csv', '11/03/2026,REXALL PHARMACY,24.99,,975.01\n11/05/2026,GROCER,50.00,,925.01\n'), bank: 'TD', format: 'chequing_csv' });
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'REXALL', category: 'Pharmacy' });
    const range = { from: '2026-11-01', to: '2026-11-30' };
    expect(await h.callError('query_transactions', { categories: ['Pharmacy'] })).toMatch(/^Pharmacy is a sensitive category, reported as Health/);
    expect(await h.callError('get_spending_summary', { group_by: 'month', categories: ['Pharmacy'], ...range })).toMatch(/filter by Health/);
    const parent = (await h.call('get_spending_summary', { group_by: 'month', categories: ['Health'], ...range })) as { grand_total_cents: number };
    expect(parent.grand_total_cents).toBe(-2499);
    const detail = (await h.call('query_transactions', { categories: ['Pharmacy'], include_sensitive_detail: true })) as { transactions: unknown[] };
    expect(detail.transactions).toHaveLength(1);
  });
});
