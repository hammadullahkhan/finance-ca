import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { tdCreditCardCsv } from '../../src/ingest/parsers/td-credit-card-csv.js';
import type { ParseResult, ParserInput } from '../../src/ingest/types.js';
import { sumCents } from '../../src/money.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'td-credit-card-csv');
const load = (name: string, filename = `td-visa-${name}`): ParserInput => ({ bytes: readFileSync(join(FIXTURES, name)), filename });
const reconciles = (r: ParseResult): boolean =>
  r.openingBalanceCents !== null &&
  r.closingBalanceCents !== null &&
  r.openingBalanceCents + sumCents(r.rows.map((x) => x.amountCents)) === r.closingBalanceCents;

describe('td-credit-card-csv: typical', () => {
  const r = tdCreditCardCsv.parse(load('typical.csv'));

  it('normalizes the balance owing to a negative liability and reconciles', () => {
    expect(r.openingBalanceCents).toBe(-64025);
    expect(r.closingBalanceCents).toBe(-33682);
    expect(r.warnings).toEqual([]);
    expect(reconciles(r)).toBe(true);
  });

  it('purchases are negative, payments and refunds positive', () => {
    const by = (d: string): number[] => r.rows.filter((x) => x.rawDescription === d).map((x) => x.amountCents);
    expect(by('EXAMPLE STREAMING SVC')).toEqual([-1699]);
    expect(by('PAYMENT - THANK YOU')).toEqual([64025]);
    expect(by('SAMPLE BOOKSTORE TORONTO ON')).toEqual([-3450, 3450]);
  });

  it('is a credit card account with no account number', () => {
    expect(r.accountHint).toEqual({ institution: 'TD', kind: 'credit_card' });
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-credit-card-csv/typical.json');
  });
});

describe('td-credit-card-csv: edge — overpayment leaves a credit balance; newest-first', () => {
  const r = tdCreditCardCsv.parse(load('edge-credit-balance-newest-first.csv'));

  it('a credit balance on the card is positive', () => {
    expect(r.rows.map((x) => x.txnDate)).toEqual(['2026-12-29', '2026-12-31', '2027-01-02']);
    expect(r.openingBalanceCents).toBe(-2000);
    expect(r.closingBalanceCents).toBe(1250);
    expect(r.warnings).toEqual([]);
    expect(reconciles(r)).toBe(true);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-credit-card-csv/edge-credit-balance-newest-first.json');
  });
});

describe('td-credit-card-csv: malformed', () => {
  const r = tdCreditCardCsv.parse(load('malformed.csv'));

  it('reports the garbage line and the row with no balance, keeps the rest', () => {
    expect(r.failedRows).toEqual([expect.objectContaining({ line: 4, reason: 'expected 5 columns, got 1' })]);
    expect(r.warnings).toEqual([expect.objectContaining({ code: 'missing_running_balance', line: 2 })]);
    expect(r.rows).toHaveLength(3);
    expect(reconciles(r)).toBe(true);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-credit-card-csv/malformed.json');
  });
});

describe('td-credit-card-csv: detect', () => {
  const bytes = readFileSync(join(FIXTURES, 'typical.csv'));
  it.each([
    ['cc-statement-1.csv', 0.95],
    ['td-chequing.csv', 0.95], // the balance rises with each debit, whatever the name says
  ])('%s → %d', (filename, confidence) => {
    expect(tdCreditCardCsv.detect({ bytes, filename }).confidence).toBe(confidence);
  });

  // Two rows are too few to tell the balance's direction: the filename decides.
  it.each([
    ['td-visa-2026-11.csv', 0.9],
    ['export.csv', 0.75],
    ['td-chequing.csv', 0.35],
  ])('too few rows, %s → %d', (filename, confidence) => {
    const short = Buffer.from('11/02/2026,SAMPLE COFFEE CO,4.50,,104.50\n11/03/2026,FAKE GROCER,10.00,,114.50\n');
    expect(tdCreditCardCsv.detect({ bytes: short, filename }).confidence).toBe(confidence);
  });
});
