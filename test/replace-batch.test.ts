/**
 * replace_batch_id deletes the target batch's transactions. A file covering
 * other dates is not its replacement (a wrong batch id): it is refused and
 * nothing changes, so no month is lost with nothing in its place.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const TD = { bank: 'TD', format: 'chequing_csv' };
const NOV = '11/03/2026,COFFEE,4.50,,995.50\n11/04/2026,GROCER,50.00,,945.50\n';

describe('replace_batch_id', () => {
  it('refuses a file whose dates do not overlap the batch it would replace', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('nov.csv', NOV), ...TD })) as { batch_id: string };
    const err = await h.callError('ingest_statement', { path: h.putStatement('may.csv', '05/03/2026,X,1.00,,99.00\n'), ...TD, replace_batch_id: r.batch_id });
    expect(err).toMatch(new RegExp(`replace_batch_id ${r.batch_id} covers 2026-11-03 to 2026-11-04, and this file covers 2026-05-03 to 2026-05-03; they do not overlap`));
    expect(h.ctx.db.prepare('SELECT batch_id FROM ingest_batches').pluck().all()).toEqual([r.batch_id]);
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get()).toBe(2);
  });

  it('replaces a batch with an overlapping corrected file', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('nov.csv', NOV), ...TD })) as { batch_id: string };
    const fixed = '11/03/2026,COFFEE,4.50,,995.50\n11/04/2026,GROCER,55.00,,940.50\n';
    const r2 = (await h.call('ingest_statement', { path: h.putStatement('nov2.csv', fixed), ...TD, replace_batch_id: r.batch_id })) as { status: string; replaced_batch_id: string };
    expect([r2.status, r2.replaced_batch_id]).toEqual(['ok', r.batch_id]);
    expect(h.ctx.db.prepare('SELECT SUM(amount_cents) FROM transactions').pluck().get()).toBe(-5950);
  });
});
