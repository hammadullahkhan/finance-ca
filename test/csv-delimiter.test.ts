/**
 * Comma, semicolon (French-locale Excel) and tab ("Unicode text") separated
 * exports read the same.
 */
import { describe, expect, it } from 'vitest';
import { detectDelimiter } from '../src/ingest/parsers/shared/csv-delimiter.js';
import { createHarness } from './helpers/harness.js';

describe('detectDelimiter', () => {
  it.each([
    ['11/03/2026,GROCER,60.00,,1940.00\n11/20/2026,CAFE,4.50,,1935.50\n', ','],
    ['03/11/2026;ÉPICERIE;60,00;;1 940,00\n20/11/2026;CAFÉ;4,50;;1 935,50\n', ';'],
    ['11/03/2026\tGROCER\t60.00\t\t1940.00\n11/20/2026\tCAFE\t4.50\t\t1935.50\n', '\t'],
    // Semicolons inside descriptions do not make a comma file semicolon-separated.
    ['11/03/2026,GROCER; AISLE 4,60.00,,1940.00\n11/20/2026,CAFE,4.50,,1935.50\n11/21/2026,A;B;C,1.00,,1934.50\n', ','],
    // Quoted French amounts in a comma file.
    ['03/11/2026,ÉPICERIE,"60,00",,"1 940,00"\n20/11/2026,CAFÉ,"4,50",,"1 935,50"\n', ','],
  ])('%j → %j', (text, d) => {
    expect(detectDelimiter(text)).toBe(d);
  });
});

describe('separated exports end to end', () => {
  const rows = async (name: string, text: string, extra: Record<string, unknown>): Promise<unknown> => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement(name, text), ...extra })) as { status: string; transactions_failed: number };
    expect(r).toMatchObject({ status: 'ok', transactions_failed: 0 });
    return h.ctx.db.prepare('SELECT txn_date, amount_cents FROM transactions ORDER BY txn_date').all();
  };

  it('a TD export with semicolons and French amounts', async () => {
    expect(await rows('td.csv', '03/11/2026;ÉPICERIE SAMPLE;60,00;;1 940,00\n20/11/2026;CAFÉ SAMPLE;4,50;;1 935,50\n', { bank: 'TD', format: 'chequing_csv' })).toEqual([
      { txn_date: '2026-11-03', amount_cents: -6000 },
      { txn_date: '2026-11-20', amount_cents: -450 },
    ]);
  });

  it('a TD export with tabs', async () => {
    expect(await rows('td.csv', '11/03/2026\tGROCER\t60.00\t\t1940.00\n11/20/2026\tCAFE\t4.50\t\t1935.50\n', { bank: 'TD', format: 'chequing_csv' })).toHaveLength(2);
  });

  it('an RBC export with semicolons, detected without bank or format', async () => {
    const csv =
      '"Account Type";"Account Number";"Transaction Date";"Cheque Number";"Description 1";"Description 2";"CAD$";"USD$"\n' +
      'Chequing;00000-0000;03/11/2026;;ÉPICERIE;;-87,45;\nChequing;00000-0000;20/11/2026;;CAFÉ;;-4,50;\n';
    expect(await rows('rbc-chequing.csv', csv, {})).toEqual([
      { txn_date: '2026-11-03', amount_cents: -8745 },
      { txn_date: '2026-11-20', amount_cents: -450 },
    ]);
  });
});
