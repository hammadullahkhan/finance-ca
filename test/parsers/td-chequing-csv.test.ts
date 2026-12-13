import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tdChequingCsv } from '../../src/ingest/parsers/td-chequing-csv.js';
import type { ParseResult, ParserInput } from '../../src/ingest/types.js';
import { sumCents } from '../../src/money.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'td-chequing-csv');
const load = (name: string, filename = name): ParserInput => ({ bytes: readFileSync(join(FIXTURES, name)), filename });

/** opening + Σ amounts === closing (doc 04 §2). */
function reconciles(r: ParseResult): boolean {
  if (r.openingBalanceCents === null || r.closingBalanceCents === null) return false;
  return r.openingBalanceCents + sumCents(r.rows.map((x) => x.amountCents)) === r.closingBalanceCents;
}

// The shape real TD chequing downloads had on 2026-12-13: every field quoted, YYYY-MM-DD, oldest first, no trailing zeros.
describe('td-chequing-csv: quoted fields and ISO dates', () => {
  const r = tdChequingCsv.parse(load('quoted-iso-dates.csv'));

  it('parses every row and reconciles', () => {
    expect(r.failedRows).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map((x) => [x.txnDate, x.amountCents])).toEqual([['2026-11-02', -8540], ['2026-11-03', -11460], ['2026-11-13', 215000], ['2026-11-13', -5000], ['2026-11-30', -1695]]);
    expect([r.openingBalanceCents, r.closingBalanceCents]).toEqual([100000, 288305]);
    expect(reconciles(r)).toBe(true);
  });

  it('is detected as chequing from the balance alone', () => {
    expect(tdChequingCsv.detect(load('quoted-iso-dates.csv', 'export.csv')).confidence).toBe(0.95);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-chequing-csv/quoted-iso-dates.json');
  });
});

describe('td-chequing-csv: typical', () => {
  const r = tdChequingCsv.parse(load('typical.csv'));

  it('parses every row and reconciles', () => {
    expect(r.rows).toHaveLength(15);
    expect(r.failedRows).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.openingBalanceCents).toBe(250000);
    expect(r.closingBalanceCents).toBe(546002);
    expect(reconciles(r)).toBe(true);
  });

  it('derives the period from the rows', () => {
    expect(r.period).toEqual({ from: '2026-11-01', to: '2026-11-30' });
    expect(r.periodSource).toBe('derived_from_rows');
  });

  it('makes debits negative and credits positive (rule 3)', () => {
    expect(r.rows[0]).toMatchObject({ txnDate: '2026-11-01', amountCents: -8540, rawDescription: 'FAKE GROCER #12 TORONTO ON' });
    expect(r.rows.find((x) => x.rawDescription === 'PAYROLL SAMPLE EMPLOYER')?.amountCents).toBe(215000);
    expect(r.rows.find((x) => x.rawDescription === 'INTEREST')?.amountCents).toBe(12);
  });

  it('keeps a quoted description with a comma intact', () => {
    expect(r.rows.map((x) => x.rawDescription)).toContain('ACME HARDWARE, UNIT 4');
  });

  it('keeps two identical same-day charges as two rows', () => {
    expect(r.rows.filter((x) => x.txnDate === '2026-11-02' && x.amountCents === -450)).toHaveLength(2);
  });

  it('captures no account number (rule 8)', () => {
    expect(r.accountHint).toEqual({ institution: 'TD', kind: 'chequing' });
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-chequing-csv/typical.json');
  });
});

describe('td-chequing-csv: edge — newest-first export across a year boundary, BOM, CRLF', () => {
  const r = tdChequingCsv.parse(load('edge-year-rollover-newest-first.csv'));

  it('re-orders oldest-first using the running balance, and reconciles', () => {
    expect(r.rows.map((x) => x.txnDate)).toEqual(['2026-12-28', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-04']);
    expect(r.warnings).toEqual([]);
    expect(r.openingBalanceCents).toBe(100000);
    expect(r.closingBalanceCents).toBe(266504);
    expect(reconciles(r)).toBe(true);
  });

  it('spans the year boundary', () => {
    expect(r.period).toEqual({ from: '2026-12-28', to: '2027-01-04' });
  });

  it('strips the BOM and CRLF', () => {
    expect(r.rows.every((x) => !x.rawDescription.includes('﻿') && !x.rawDescription.includes('\r'))).toBe(true);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-chequing-csv/edge-year-rollover-newest-first.json');
  });
});

describe('td-chequing-csv: malformed', () => {
  const r = tdChequingCsv.parse(load('malformed.csv'));

  it('puts every bad line in failedRows with its raw text — never drops a line', () => {
    expect(r.failedRows.map((f) => f.line)).toEqual([2, 3, 5, 6]);
    expect(r.failedRows[0]?.reason).toMatch(/invalid date/);
    expect(r.failedRows[1]?.reason).toMatch(/exactly one of debit/);
    expect(r.failedRows[2]?.reason).toMatch(/expected 5 columns/);
    expect(r.failedRows[3]?.reason).toMatch(/not a money amount/);
    expect(r.failedRows[2]?.raw).toBe('10/05/2026,TOO FEW COLUMNS,1.00');
    expect(r.rows).toHaveLength(3);
  });

  it('flags the running-balance breaks the missing rows cause', () => {
    expect(r.warnings.filter((w) => w.code === 'running_balance_mismatch').map((w) => w.line)).toEqual([4, 7]);
  });

  it('does not reconcile', () => {
    expect(reconciles(r)).toBe(false);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-chequing-csv/malformed.json');
  });
});

describe('td-chequing-csv: detect', () => {
  const bytes = readFileSync(join(FIXTURES, 'typical.csv'));
  it.each([
    ['export.csv', 0.95],
    ['td-visa-2026-11.csv', 0.95], // the balance falls with each debit, whatever the name says
    ['typical.txt', 0],
  ])('%s → %d', (filename, confidence) => {
    expect(tdChequingCsv.detect({ bytes, filename }).confidence).toBe(confidence);
  });

  it('a card file is not chequing, whatever its name', () => {
    const card = readFileSync(join(FIXTURES, '..', 'td-credit-card-csv', 'typical.csv'));
    expect(tdChequingCsv.detect({ bytes: card, filename: 'td-chequing.csv' }).confidence).toBe(0.2);
  });

  // Two rows are too few to tell the balance's direction: the filename decides.
  it.each([
    ['export.csv', 0.75],
    ['td-chequing-2026-11.csv', 0.9],
    ['td-visa-2026-11.csv', 0.35],
  ])('too few rows, %s → %d', (filename, confidence) => {
    const short = Buffer.from('11/02/2026,SAMPLE COFFEE CO,4.50,,995.50\n11/03/2026,FAKE GROCER,10.00,,985.50\n');
    expect(tdChequingCsv.detect({ bytes: short, filename }).confidence).toBe(confidence);
  });

  it('rejects a CSV of a different shape', () => {
    expect(tdChequingCsv.detect({ bytes: Buffer.from('a,b,c\n1,2,3\n'), filename: 'x.csv' }).confidence).toBe(0);
  });

  it('is pure: same bytes, same result', () => {
    expect(tdChequingCsv.parse(load('typical.csv'))).toEqual(tdChequingCsv.parse(load('typical.csv')));
  });
});
