/**
 * A statement is untrusted input: junk rows and oversized fields are bounded
 * before storage, so no tool response grows with the size of a hostile file.
 */
import { describe, expect, it } from 'vitest';
import { MAX_DESCRIPTION_CHARS, MAX_FAILED_ROWS_KEPT } from '../src/ingest/bounds.js';
import { createHarness } from './helpers/harness.js';

describe('size bounds on ingested data', () => {
  it('keeps the first failed rows, counts them all, and shortens long fields', async () => {
    const h = await createHarness();
    const long = `SAMPLE ${'X'.repeat(5000)}`;
    const text =
      `11/01/2026,${long},1.00,,99.00\n` +
      Array.from({ length: 150 }, (_, i) => `11/02/2026,BAD ROW ${i} ${'Y'.repeat(1000)},abc,,xyz`).join('\n') +
      '\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', text), bank: 'TD', format: 'chequing_csv' })) as {
      status: string;
      batch_id: string;
      transactions_failed: number;
      warnings: { code: string }[];
    };
    expect(r.status).toBe('ok');
    expect(r.transactions_failed).toBe(150);
    expect(r.warnings.map((w) => w.code)).toContain('description_truncated');

    const rep = (await h.call('get_ingest_report', { batch_id: r.batch_id })) as { rows_failed: number; failed_rows: { raw: string; reason: string }[]; failed_rows_truncated: boolean };
    expect(rep.rows_failed).toBe(150);
    expect(rep.failed_rows).toHaveLength(MAX_FAILED_ROWS_KEPT);
    expect(rep.failed_rows_truncated).toBe(true);
    expect(Math.max(...rep.failed_rows.map((f) => f.raw.length))).toBeLessThanOrEqual(200);
    expect(JSON.stringify(rep).length).toBeLessThan(40_000);

    const q = (await h.call('query_transactions', {})) as { transactions: { raw_description: string | null }[] };
    expect(q.transactions[0]?.raw_description).toHaveLength(MAX_DESCRIPTION_CHARS);
    expect(q.transactions[0]?.raw_description?.endsWith('…')).toBe(true);
  });

  it('a file within bounds is untouched and says nothing', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', '11/01/2026,BAD,abc,,xyz\n11/02/2026,SAMPLE CAFE,5.00,,95.00\n'), bank: 'TD', format: 'chequing_csv' })) as {
      batch_id: string;
      warnings: { code: string }[];
    };
    expect(r.warnings.map((w) => w.code)).not.toContain('description_truncated');
    const rep = (await h.call('get_ingest_report', { batch_id: r.batch_id })) as { failed_rows: unknown[]; failed_rows_truncated: boolean };
    expect(rep).toMatchObject({ failed_rows: [{ raw: '11/01/2026,BAD,abc,,xyz' }], failed_rows_truncated: false });
  });
});
