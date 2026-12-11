/**
 * A statement stored with some unreadable rows reconciles over the rows it
 * kept, so nothing else flags it; totals over its period silently lack the
 * failed rows. coverage_warning names those batches (code failed_rows).
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

type Summary = { coverage_warning: { codes: string[]; message: string; failed_rows: { batch_id: string; rows_failed: number }[] } | null };

describe('coverage_warning failed_rows', () => {
  it('names a batch stored with failed rows in totals over its period', async () => {
    const h = await createHarness();
    // The middle row's amount (Excel's scientific notation) is refused as a row.
    const csv = '11/01/2026,COFFEE,4.50,,995.50\n11/15/2026,RENT,1.5E+03,,-504.50\n11/29/2026,X,1.00,,-505.50\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' })) as { batch_id: string; transactions_failed: number };
    expect(r.transactions_failed).toBe(1);
    const s = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'category' })) as Summary;
    expect(s.coverage_warning?.codes).toContain('failed_rows');
    expect(s.coverage_warning?.failed_rows).toEqual([{ batch_id: r.batch_id, account_id: 'td-chequing', rows_failed: 1 }]);
    expect(s.coverage_warning?.message).toMatch(/rows that could not be read and were not stored, so totals may be missing them/);
  });

  it('is absent when every row was read', async () => {
    const h = await createHarness();
    const csv = '11/01/2026,COFFEE,4.50,,995.50\n11/29/2026,X,1.00,,994.50\n';
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' });
    const s = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'category' })) as Summary;
    expect(s.coverage_warning?.codes ?? []).not.toContain('failed_rows');
  });
});
