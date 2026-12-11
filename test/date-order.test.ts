/**
 * Slash dates are month/day in English exports and often day/month in French
 * ones. The order is decided from the whole file, never row by row, so a
 * day-first file is not half swapped and half refused.
 */
import { describe, expect, it } from 'vitest';
import { slashDateOrder } from '../src/ingest/dates.js';
import { createHarness } from './helpers/harness.js';

describe('slashDateOrder', () => {
  it.each([
    [['11/03/2026', '11/20/2026'], { order: 'mdy', basis: 'numbers' }],
    [['03/11/2026', '20/11/2026'], { order: 'dmy', basis: 'numbers' }],
    [['13/11/2026', '11/13/2026'], { order: 'mixed', basis: 'numbers' }],
    // Every number ≤ 12: only day/month keeps the rows in date order (Nov 3, Nov 10, Dec 2).
    [['03/11/2026', '10/11/2026', '02/12/2026'], { order: 'dmy', basis: 'sequence' }],
    // Only month/day does (Mar 11, Oct 11, Dec 2 → Mar 11, Oct 11, Dec 2 vs Nov 3, Nov 10, Feb 12).
    [['03/11/2026', '10/11/2026', '12/02/2026'], { order: 'mdy', basis: 'sequence' }],
    // Neither reading is in order.
    [['05/01/2026', '01/03/2026', '03/02/2026'], { order: 'mdy', basis: 'assumed' }],
    // A garbage date is not evidence.
    [['13/45/2026', '11/20/2026'], { order: 'mdy', basis: 'numbers' }],
  ])('%j → %j', (texts, reading) => {
    expect(slashDateOrder(texts)).toEqual(reading);
  });
});

describe('day-first exports', () => {
  it('a TD export with day/month dates stores the right dates', async () => {
    const h = await createHarness();
    const csv = '03/11/2026,ÉPICERIE SAMPLE,"60,00",,"1 940,00"\n20/11/2026,CAFÉ SAMPLE,"4,50",,"1 935,50"\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' })) as { status: string; warnings: { code: string }[] };
    expect(r.status).toBe('ok');
    expect(r.warnings.map((w) => w.code)).toContain('day_first_dates');
    expect(h.ctx.db.prepare('SELECT txn_date FROM transactions ORDER BY txn_date').pluck().all()).toEqual(['2026-11-03', '2026-11-20']);
  });

  it('an RBC export with day/month dates stores the right dates', async () => {
    const h = await createHarness();
    const csv =
      '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"\n' +
      'Chequing,00000-0000,03/11/2026,,ÉPICERIE,,-87.45,\nChequing,00000-0000,10/11/2026,,CAFÉ,,-4.50,\nChequing,00000-0000,02/12/2026,,PAIE,,2150.00,\n';
    await h.call('ingest_statement', { path: h.putStatement('rbc.csv', csv), bank: 'RBC', format: 'chequing_csv' });
    expect(h.ctx.db.prepare('SELECT txn_date FROM transactions ORDER BY txn_date').pluck().all()).toEqual(['2026-11-03', '2026-11-10', '2026-12-02']);
  });

  it('a French TD export is detected without bank or format', async () => {
    const h = await createHarness();
    const csv = '03/11/2026,ÉPICERIE SAMPLE,"60,00",,"1 940,00"\n20/11/2026,CAFÉ SAMPLE,"4,50",,"1 935,50"\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('td-cheques.csv', csv) })) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'ok', account_id: 'td-chequing', balance_reconciles: true });
  });

  it('a file mixing both orders is refused', async () => {
    const h = await createHarness();
    const csv = '13/11/2026,A,1.00,,99.00\n11/14/2026,B,1.00,,98.00\n';
    const err = await h.callError('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' });
    expect(err).toMatch(/neither consistently month\/day\/year nor day\/month\/year/);
  });
});
