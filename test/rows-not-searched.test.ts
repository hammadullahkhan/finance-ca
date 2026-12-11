/**
 * A merchant search never matches a redacted row (doc 06 §3.1), but it must
 * say how many rows it did not search, or "0 matches for Rexall" reads as "no
 * Rexall purchases". The count ignores the search text, so it cannot be used
 * to probe for one merchant.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const CSV = '11/03/2026,REXALL #123 TORONTO ON,25.00,,975.00\n11/04/2026,FAKE GROCER,40.00,,935.00\n11/05/2026,SAMPLE DENTAL CLINIC,90.00,,845.00\n';

async function harness(settings?: Record<string, unknown>): Promise<Awaited<ReturnType<typeof createHarness>>> {
  const h = await createHarness(settings as never);
  await h.call('ingest_statement', { path: h.putStatement('td.csv', CSV), bank: 'TD', format: 'chequing_csv' });
  return h;
}

type R = { total_matching: number; rows_not_searched?: { count: number; reason: string } };

describe('rows_not_searched', () => {
  it('counts the health rows a merchant search skipped, whatever the search text', async () => {
    const h = await harness();
    const rexall = (await h.call('query_transactions', { merchant_contains: 'rexall' })) as R;
    const other = (await h.call('query_transactions', { merchant_contains: 'zzz' })) as R;
    expect(rexall).toMatchObject({ total_matching: 0, rows_not_searched: { count: 2 } });
    expect(rexall.rows_not_searched?.reason).toMatch(/health categories.*include_sensitive_detail: true/);
    expect(other.rows_not_searched).toEqual(rexall.rows_not_searched); // no probing by text
  });

  it('follows the other filters', async () => {
    const h = await harness();
    expect(((await h.call('query_transactions', { merchant_contains: 'x', to: '2026-11-03' })) as R).rows_not_searched?.count).toBe(1);
    expect(((await h.call('query_transactions', { merchant_contains: 'x', from: '2026-11-04', to: '2026-11-04' })) as R).rows_not_searched).toBeUndefined();
  });

  it('is absent without a text filter, and with include_sensitive_detail', async () => {
    const h = await harness();
    expect(((await h.call('query_transactions', {})) as R).rows_not_searched).toBeUndefined();
    const full = (await h.call('query_transactions', { merchant_contains: 'rexall', include_sensitive_detail: true })) as R;
    expect(full).toMatchObject({ total_matching: 1 });
    expect(full.rows_not_searched).toBeUndefined();
  });

  it('counts every row when all merchants are redacted', async () => {
    const h = await harness({ redact_merchants: true });
    const r = (await h.call('query_transactions', { merchant_contains: 'grocer' })) as R;
    expect(r).toMatchObject({ total_matching: 0, rows_not_searched: { count: 3 } });
    expect(r.rows_not_searched?.reason).toMatch(/redact_merchants/);
  });
});
