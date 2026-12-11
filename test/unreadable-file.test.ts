/**
 * A file with no readable row is refused and nothing is stored, so its hash is
 * not recorded and the same file can be ingested once it is readable.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const count = (h: Awaited<ReturnType<typeof createHarness>>, table: string): unknown => h.ctx.db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get();

describe('a file with no readable row', () => {
  it('is refused with the count and reasons, nothing stored, and can be tried again', async () => {
    const h = await createHarness();
    const junk = 'REXALL #1234,not a date,1.00,,99.00\nanother,bad,row,,x\n';
    const path = h.putStatement('junk.csv', junk);
    const err = await h.callError('ingest_statement', { path, bank: 'TD', format: 'chequing_csv' });
    expect(err).toMatch(/could not read any row of junk\.csv \(2 failed; for example: .*invalid date/);
    expect(err).not.toMatch(/REXALL/); // reasons quote fields; quoted text is withheld
    expect([count(h, 'ingest_batches'), count(h, 'transactions'), count(h, 'accounts')]).toEqual([0, 0, 0]);
    // The same file again: refused again, not "already_ingested".
    expect(await h.callError('ingest_statement', { path, bank: 'TD', format: 'chequing_csv' })).toMatch(/could not read any row/);
  });

  it('a file with some readable rows is stored, with its failed rows reported', async () => {
    const h = await createHarness();
    const csv = '11/03/2026,FAKE GROCER,60.00,,940.00\nbad,row,,,\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' })) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'ok', transactions_inserted: 1, transactions_failed: 1 });
  });
});
