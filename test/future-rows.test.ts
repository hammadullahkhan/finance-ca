/**
 * A statement holds no transactions after the day it was downloaded. A row
 * dated later means a misread date; stored, it would stretch the period over
 * months that have not happened and hide their gaps. The file is refused and
 * nothing stored; one day of slack covers a bank a time zone ahead.
 */
import { readFileSync } from 'node:fs';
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

  it('stores a stated period ending after today as ending at today, with a warning', async () => {
    const h = await createHarness();
    const ofx = readFileSync('test/fixtures/ofx/typical-chequing.ofx', 'latin1').replace(/<DTEND>\d{8}/, '<DTEND>20270331');
    const r = (await h.call('ingest_statement', { path: h.putStatement('x.ofx', Buffer.from(ofx, 'latin1')), bank: 'Other', format: 'ofx' })) as {
      period: { from: string; to: string };
      warnings: { code: string }[];
    };
    expect(r.period).toEqual({ from: '2026-11-01', to: '2026-12-10' });
    expect(r.warnings.map((w) => w.code)).toContain('period_end_after_today');
    // Covered through today; the months after it have not happened, so none is missing.
    const gaps = (await h.call('get_coverage_gaps', { from: '2026-11-01', to: '2027-03-31' })) as { gaps: unknown[] };
    expect(gaps.gaps).toEqual([]);
  });

  it('refuses a stated period that starts after today', async () => {
    const h = await createHarness();
    const ofx = readFileSync('test/fixtures/ofx/typical-chequing.ofx', 'latin1')
      .replace(/<DTSTART>\d{8}/, '<DTSTART>20270101')
      .replace(/<DTEND>\d{8}/, '<DTEND>20270331')
      .replace(/<STMTTRN>[\s\S]*<\/STMTTRN>/, '');
    const err = await h.callError('ingest_statement', { path: h.putStatement('x.ofx', Buffer.from(ofx, 'latin1')), bank: 'Other', format: 'ofx' });
    expect(err).toMatch(/states a period from 2027-01-01, after today \(2026-12-10\)/);
  });
});
