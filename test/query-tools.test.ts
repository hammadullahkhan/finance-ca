import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const FIX = join(import.meta.dirname, 'fixtures', 'td-chequing-csv');
const typical = readFileSync(join(FIX, 'typical.csv'));

interface Txn {
  date: string;
  amount_cents: number;
  merchant: string | null;
  raw_description: string | null;
  category: string | null;
  redacted: boolean;
  is_transfer: boolean;
}
interface TxnResult {
  transactions: Txn[];
  total_matching: number;
  returned: number;
  truncated: boolean;
  coverage_warning: unknown;
}
interface Summary {
  rows: { month?: string; category?: string; merchant?: string; total_cents: number; txn_count: number }[];
  grand_total_cents: number;
  transfers_excluded: { total_cents: number; txn_count: number } | null;
  coverage_warning: { batches: { batch_id: string }[] } | null;
}

/** Ingests the typical November fixture and hand-categorizes two rows (Phase 2 automates this). */
async function november(settings: Record<string, unknown> = {}): Promise<Harness> {
  const h = await createHarness(settings);
  await h.call('ingest_statement', { path: h.putStatement('td-chequing-2026-11.csv', typical) });
  h.ctx.db.prepare(`UPDATE transactions SET category = 'Pharmacy' WHERE raw_description = 'FAKE PHARMACY #3'`).run();
  h.ctx.db
    .prepare(`UPDATE transactions SET category = 'Credit Card Payment', is_transfer = 1, transfer_source = 'rule:test' WHERE raw_description = 'TD VISA PAYMENT'`)
    .run();
  return h;
}

describe('get_spending_summary', () => {
  it('answers "what did I spend in November?" (Phase 1 exit criterion)', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing-2026-11.csv', typical) });
    const s = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'month' })) as Summary;
    // Every debit in the fixture, summed by hand, is 134,010 cents. The $640.25 Visa payment is
    // categorized as a transfer by the default rules and reported separately, not as spending.
    expect(s.rows).toEqual([expect.objectContaining({ month: '2026-11', total_cents: -134010 + 64025, txn_count: 11 })]);
    expect(s.grand_total_cents).toBe(-69985);
    expect(s.transfers_excluded).toEqual(expect.objectContaining({ total_cents: -64025, txn_count: 1 }));
    expect(s.coverage_warning).toBeNull();
  });

  it('excludes transfers by default and reports them separately', async () => {
    const h = await november();
    const s = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'month' })) as Summary;
    expect(s.grand_total_cents).toBe(-134010 + 64025);
    expect(s.transfers_excluded).toEqual(expect.objectContaining({ total_cents: -64025, txn_count: 1 }));
    const all = (await h.call('get_spending_summary', { group_by: 'month', include_transfers: true })) as Summary;
    expect(all.grand_total_cents).toBe(-134010);
    expect(all.transfers_excluded).toBeNull();
  });

  it('reports income with direction "in"', async () => {
    const h = await november();
    const s = (await h.call('get_spending_summary', { group_by: 'month', direction: 'in' })) as Summary;
    expect(s.grand_total_cents).toBe(430012);
  });

  it('reports sensitive categories under their parent unless asked', async () => {
    const h = await november();
    const s = (await h.call('get_spending_summary', { group_by: 'category' })) as Summary;
    const names = s.rows.map((r) => r.category);
    expect(names).toContain('Health');
    expect(names).not.toContain('Pharmacy');
    const byMerchant = (await h.call('get_spending_summary', { group_by: 'merchant' })) as Summary;
    expect(byMerchant.rows.map((r) => r.merchant)).not.toContain('FAKE PHARMACY #3');
    const detail = (await h.call('get_spending_summary', { group_by: 'category', include_sensitive_detail: true })) as Summary;
    expect(detail.rows.map((r) => r.category)).toContain('Pharmacy');
  });

  it('filters by parent category', async () => {
    const h = await november();
    const s = (await h.call('get_spending_summary', { group_by: 'category', categories: ['Health'] })) as Summary;
    expect(s.grand_total_cents).toBe(-1899);
  });

  it('carries a coverage_warning when a batch in range did not reconcile', async () => {
    const h = await november();
    const bad = h.putStatement('chequing-october-broken.csv', readFileSync(join(FIX, 'malformed.csv')));
    await h.call('ingest_statement', { path: bad, bank: 'TD', format: 'chequing_csv' });
    const oct = (await h.call('get_spending_summary', { from: '2026-10-01', to: '2026-10-31', group_by: 'month' })) as Summary;
    expect(oct.coverage_warning?.batches).toHaveLength(1);
    const nov = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'month' })) as Summary;
    expect(nov.coverage_warning).toBeNull();
  });
});

describe('query_transactions', () => {
  it('returns rows newest first with cents and display strings', async () => {
    const h = await november();
    const r = (await h.call('query_transactions', { limit: 3 })) as TxnResult;
    expect(r.transactions.map((t) => t.date)).toEqual(['2026-11-30', '2026-11-28', '2026-11-25']);
    expect(r.transactions[0]).toEqual(expect.objectContaining({ amount_cents: 12, amount_display: '$0.12' }));
  });

  it('marks a partial list as truncated', async () => {
    const h = await november();
    const r = (await h.call('query_transactions', { limit: 5 })) as TxnResult;
    expect(r).toEqual(expect.objectContaining({ total_matching: 15, returned: 5, truncated: true }));
  });

  it('redacts sensitive rows, and a text filter cannot find them (doc 06 §3.1)', async () => {
    const h = await november();
    const all = (await h.call('query_transactions', { categories: ['Health'] })) as TxnResult;
    expect(all.transactions).toEqual([
      expect.objectContaining({ amount_cents: -1899, category: 'Health', merchant: null, raw_description: null, redacted: true }),
    ]);
    const probe = (await h.call('query_transactions', { merchant_contains: 'pharmacy' })) as TxnResult;
    expect(probe.total_matching).toBe(0);
    const detail = (await h.call('query_transactions', { merchant_contains: 'pharmacy', include_sensitive_detail: true })) as TxnResult;
    expect(detail.transactions[0]).toEqual(expect.objectContaining({ raw_description: 'FAKE PHARMACY #3', category: 'Pharmacy' }));
    expect(detail.transactions[0]).not.toHaveProperty('redacted');
  });

  it('redact_merchants hides every merchant and text filters match nothing', async () => {
    const h = await november({ redact_merchants: true });
    const r = (await h.call('query_transactions', {})) as TxnResult;
    expect(r.transactions.every((t) => t.merchant === null && t.raw_description === null && t.redacted)).toBe(true);
    const probe = (await h.call('query_transactions', { merchant_contains: 'grocer' })) as TxnResult;
    expect(probe.total_matching).toBe(0);
  });

  it('filters by direction, absolute amount and transfers', async () => {
    const h = await november();
    const big = (await h.call('query_transactions', { direction: 'out', min_amount_cents: 10000, order_by: 'amount' })) as TxnResult;
    expect(big.transactions.map((t) => t.amount_cents)).toEqual([-64025, -20000, -12000, -11237, -10000]);
    const noTransfers = (await h.call('query_transactions', { direction: 'out', min_amount_cents: 10000, include_transfers: false })) as TxnResult;
    expect(noTransfers.total_matching).toBe(4);
  });

  it('rejects an impossible date', async () => {
    const h = await november();
    expect(await h.callError('query_transactions', { from: '2026-02-30' })).toMatch(/real date/);
  });
});

describe('list_accounts', () => {
  it('reports balance, coverage and statement count', async () => {
    const h = await november();
    const r = (await h.call('list_accounts')) as { accounts: unknown[] };
    expect(r.accounts).toEqual([
      expect.objectContaining({
        account_id: 'td-chequing',
        institution: 'TD',
        kind: 'chequing',
        latest_balance_cents: 546002,
        latest_balance_display: '$5,460.02',
        latest_balance_date: '2026-11-30',
        statements_ingested: 1,
        coverage: { from: '2026-11-01', to: '2026-11-30' },
        unreconciled_statements: 0,
      }),
    ]);
  });
});
