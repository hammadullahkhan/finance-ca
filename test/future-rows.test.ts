/**
 * A statement holds no transactions after the day it was downloaded. A row
 * dated later means a misread date; stored, it would stretch the period over
 * months that have not happened and hide their gaps. The file is refused and
 * nothing stored; one day of slack covers a bank a time zone ahead.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const TD = { bank: 'TD', format: 'chequing_csv' };

describe('rows dated after today', () => {
  it('refuses the file, naming the date and line, and stores nothing', async () => {
    const h = await createHarness(); // today 2026-12-10
    const csv = '11/28/2026,COFFEE,4.50,,995.50\n12/02/2026,GROCER,50.00,,945.50\n03/01/2027,RENT,1000.00,,-54.50\n';
    const err = await h.callError('ingest_statement', { path: h.putStatement('td.csv', csv), ...TD });
    expect(err).toBe(
      '1 row(s) of td.csv are dated after today (2026-12-10), for example 2027-03-01 on line 3. A statement holds no future transactions, so a date was probably misread (day and month swapped?). Nothing was stored.',
    );
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM ingest_batches').pluck().get()).toBe(0);
  });

  it('accepts a row dated tomorrow (the bank a time zone ahead)', async () => {
    const h = await createHarness();
    const csv = '12/09/2026,COFFEE,4.50,,995.50\n12/11/2026,GROCER,50.00,,945.50\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), ...TD })) as { status: string };
    expect(r.status).toBe('ok');
  });
});
