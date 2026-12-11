/**
 * Amounts as Canadian bank exports print them, English and French. A French
 * reading is taken only where it is unambiguous; everything else is refused,
 * never guessed (a misread amount is silent, a refused one is reported).
 */
import { describe, expect, it } from 'vitest';
import { parseStatementAmount } from '../src/money.js';
import { createHarness } from './helpers/harness.js';

const NBSP = ' ';
const NNBSP = ' ';

describe('parseStatementAmount', () => {
  it.each([
    ['12.34', 1234],
    ['1,234.56', 123456],
    ['-12.34', -1234],
    ['(12.34)', -1234],
    ['$1,234.56', 123456],
    ['12,34', 1234],
    ['-12,34', -1234],
    ['1 234,56', 123456],
    [`1${NBSP}234,56`, 123456],
    [`12${NNBSP}345${NNBSP}678,90`, 1234567890],
    ['12,34 $', 1234],
    ['-1 234,56 $', -123456],
    ['(12,34 $)', -1234],
    ['1 234.56', 123456],
    ['0,99', 99],
    ['1,234', 123400], // English thousands: three digits after the comma
    ['\u221260.00', -6000],
    ['+60.00', 6000],
    ['+$1,940.00', 194000],
  ])('%j → %i cents', (text, cents) => {
    expect(parseStatementAmount(text)).toBe(cents);
  });

  it.each(['12,3', '12,345,6', '1.234,56', '1,23,45', '12 34', '12,34,56', '', 'abc', '--5', '+-5.00', '++5.00', '+', '1.94E+03'])('refuses %j', (text) => {
    expect(() => parseStatementAmount(text)).toThrow();
  });
});

describe('French amounts in exports', () => {
  it('a TD export with comma decimals reads and reconciles', async () => {
    const h = await createHarness();
    const csv = '11/02/2026,ÉPICERIE SAMPLE,"60,00",,"1 940,00"\n11/20/2026,CAFÉ SAMPLE,"4,50",,"1 935,50"\n';
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', csv), bank: 'TD', format: 'chequing_csv' })) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'ok', transactions_inserted: 2, transactions_failed: 0, balance_reconciles: true, closing_balance_cents: 193550 });
  });

  it('an RBC export with comma decimals reads', async () => {
    const h = await createHarness();
    const csv =
      '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"\n' +
      'Chequing,00000-0000,11/1/2026,,PAIE,,"2 150,00",\nChequing,00000-0000,11/3/2026,,ÉPICERIE,,"-87,45",\n';
    await h.call('ingest_statement', { path: h.putStatement('rbc.csv', csv), bank: 'RBC', format: 'chequing_csv' });
    expect(h.ctx.db.prepare('SELECT amount_cents FROM transactions ORDER BY txn_date').pluck().all()).toEqual([215000, -8745]);
  });
});
