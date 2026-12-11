/**
 * An export opened and saved again in Excel: dates rewritten as ISO
 * ("2026-11-03") or with a named month ("03-Nov-26", "3 nov. 2026"), trailing
 * zeros dropped ("60" for 60.00), and rows of empty cells (",,,,") at the end.
 */
import { describe, expect, it } from 'vitest';
import { parseExportDate } from '../src/ingest/dates.js';
import { createHarness } from './helpers/harness.js';

describe('parseExportDate', () => {
  it.each([
    ['2026-11-03', 'mdy', '2026-11-03'],
    ['2026-11-03', 'dmy', '2026-11-03'],
    ['03-Nov-26', 'mdy', '2026-11-03'],
    ['3 nov. 2026', 'dmy', '2026-11-03'],
    ['03-déc-26', 'mdy', '2026-12-03'],
    ['15-août-2026', 'mdy', '2026-08-15'],
    ['11/03/2026', 'mdy', '2026-11-03'],
    ['11/03/2026', 'dmy', '2026-03-11'],
    ['2026-02-30', 'mdy', null],
    ['03-Foo-26', 'mdy', null],
    ['11.21.2026', 'mdy', null],
    ['11/3/26', 'mdy', '2026-11-03'],
    ['3/11/26', 'dmy', '2026-11-03'],
    ['11-03-2026', 'mdy', '2026-11-03'],
    ['2026/11/3', 'dmy', '2026-11-03'],
    ['2026-11-3', 'mdy', '2026-11-03'],
    ['Nov 3, 2026', 'dmy', '2026-11-03'],
    ['November 3, 2026', 'mdy', '2026-11-03'],
    ['3 novembre 2026', 'mdy', '2026-11-03'],
    ['3 décembre 26', 'mdy', '2026-12-03'],
    ['11/03-2026', 'mdy', null],
    ['Novembre 31, 2026', 'mdy', null],
    ['2026-13-01', 'mdy', null],
    ['20261103', 'mdy', null],
  ] as const)('%s (%s) → %s', (text, order, iso) => {
    expect(parseExportDate(text, order)).toBe(iso);
  });
});

describe('re-saved exports end to end', () => {
  const ingest = async (name: string, text: string, extra: Record<string, unknown>): Promise<{ r: Record<string, unknown>; dates: unknown }> => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement(name, text), ...extra })) as Record<string, unknown>;
    return { r, dates: h.ctx.db.prepare('SELECT txn_date FROM transactions ORDER BY txn_date').pluck().all() };
  };
  const TD = { bank: 'TD', format: 'chequing_csv' };

  it.each([
    ['ISO dates', '2026-11-03,GROCER,60.00,,940.00\n2026-11-20,CAFE,4.50,,935.50\n'],
    ['named months', '03-Nov-26,GROCER,60.00,,940.00\n20-Nov-26,CAFE,4.50,,935.50\n'],
    ['two-digit years', '11/3/26,GROCER,60.00,,940.00\n11/20/26,CAFE,4.50,,935.50\n'],
    ['year-first slashes', '2026/11/3,GROCER,60.00,,940.00\n2026/11/20,CAFE,4.50,,935.50\n'],
    ['long English dates', '"Nov 3, 2026",GROCER,60.00,,940.00\n"Nov 20, 2026",CAFE,4.50,,935.50\n'],
    ['no trailing zeros, blank rows', '11/3/2026,GROCER,60,,940\n11/20/2026,CAFE,4.5,,935.5\n,,,,\n,,,,\n'],
  ])('a TD export with %s', async (_label, csv) => {
    const { r, dates } = await ingest('td.csv', csv, TD);
    expect(r).toMatchObject({ status: 'ok', transactions_failed: 0, balance_reconciles: true });
    expect(dates).toEqual(['2026-11-03', '2026-11-20']);
  });

  it('an RBC export with ISO dates, detected without bank or format', async () => {
    const csv =
      '"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"\n' +
      'Chequing,00000-0000,2026-11-03,,GROCER,,-87.45,\nChequing,00000-0000,2026-11-20,,CAFE,,-4.5,\n';
    const { r, dates } = await ingest('rbc-chequing.csv', csv, {});
    expect(r).toMatchObject({ status: 'ok', transactions_failed: 0 });
    expect(dates).toEqual(['2026-11-03', '2026-11-20']);
  });
});
