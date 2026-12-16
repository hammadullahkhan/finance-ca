/**
 * The general PDF reader (doc 04 §3.2): reads a bank or card PDF no dedicated parser knows, and keeps it only when
 * opening + every row = closing, to the cent. Fixtures are synthetic text specs rendered by test/helpers/make-pdf.ts.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractPdfLayout } from '../../src/ingest/pdf/layout.js';
import { genericChequingPdf, genericCreditCardPdf } from '../../src/ingest/parsers/generic-pdf.js';
import { rankParsers } from '../../src/ingest/registry.js';
import type { ParseResult, ParserInput } from '../../src/ingest/types.js';
import { sumCents } from '../../src/money.js';
import { createHarness } from '../helpers/harness.js';
import { makePdf } from '../helpers/make-pdf.js';

const DIR = join(import.meta.dirname, '..', 'fixtures');
const spec = (name: string): string => readFileSync(join(DIR, name), 'utf8');
const load = async (name: string): Promise<ParserInput> => {
  const bytes = makePdf(spec(name));
  return { bytes, filename: 'statement.pdf', pdf: await extractPdfLayout(bytes) };
};
const reconciles = (r: ParseResult): boolean =>
  r.openingBalanceCents !== null && r.closingBalanceCents !== null && r.openingBalanceCents + sumCents(r.rows.map((x) => x.amountCents)) === r.closingBalanceCents;
const table = (r: ParseResult): [string, string | null, number, string][] => r.rows.map((x) => [x.txnDate, x.postedDate ?? null, x.amountCents, x.rawDescription]);

describe('general PDF reader: bank account with withdrawal, deposit and balance columns', async () => {
  const input = await load('general-pdf/chequing-typical.txt');
  const r = genericChequingPdf.parse(input);

  it('is picked for a layout no bank parser knows, and only as a chequing statement', () => {
    expect(genericChequingPdf.detect(input).confidence).toBe(0.65);
    expect(genericCreditCardPdf.detect(input).confidence).toBe(0);
    expect(rankParsers(input)[0]?.parser.id).toBe('general-chequing-pdf');
  });

  it('reads the period, the balances, last 4 digits only, and adds up', () => {
    expect(r.period).toEqual({ from: '2026-03-01', to: '2026-03-31' });
    expect(r.accountHint).toEqual({ institution: 'Other', kind: 'chequing', mask: '1234' });
    expect([r.openingBalanceCents, r.closingBalanceCents]).toEqual([120000, 242067]);
    expect(reconciles(r)).toBe(true);
    expect(r.failedRows).toEqual([]);
    expect(r.warnings.map((w) => w.code)).toEqual(['general_pdf_reader']);
  });

  it('dates the rows printed under a day, and takes each sign from its column and the running balance', () => {
    expect(table(r)).toEqual([
      ['2026-03-03', null, -8540, 'FAKE GROCER #12'],
      ['2026-03-03', null, -475, 'SAMPLE COFFEE CO'],
      ['2026-03-13', null, 250000, 'EXAMPLE EMPLOYER PAYROLL'],
      ['2026-03-15', null, -12018, 'EXAMPLE HYDRO UTILITY'],
      ['2026-03-15', null, -6500, 'EXAMPLE PHONE CO'],
      ['2026-03-20', null, -100000, 'E-TRANSFER SENT'],
      ['2026-03-31', null, -400, 'MONTHLY FEE'],
    ]);
    expect(r.rows.map((x) => x.balanceCents)).toEqual([111460, 110985, 360985, 348967, 342467, 242467, 242067]);
  });
});

describe('general PDF reader: credit card from December into January', async () => {
  const input = await load('general-pdf/card-typical.txt');
  const r = genericCreditCardPdf.parse(input);

  it('is a card statement, owed balances negative, and adds up', () => {
    expect(genericCreditCardPdf.detect(input).confidence).toBe(0.65);
    expect(genericChequingPdf.detect(input).confidence).toBe(0);
    expect(r.period).toEqual({ from: '2026-12-06', to: '2027-01-05' });
    expect(r.accountHint).toEqual({ institution: 'Other', kind: 'credit_card', mask: '4321' });
    expect([r.openingBalanceCents, r.closingBalanceCents]).toEqual([-51230, -23015]);
    expect(reconciles(r)).toBe(true);
  });

  it('gives each row its year, purchases negative, CR credits positive, posting dates kept', () => {
    expect(table(r)).toEqual([
      ['2026-12-04', '2026-12-06', -4520, 'SAMPLE BOOKSTORE'],
      ['2026-12-10', '2026-12-11', 51230, 'PAYMENT RECEIVED - THANK YOU'],
      ['2026-12-28', '2026-12-29', -1699, 'EXAMPLE STREAMING SVC'],
      ['2026-12-31', '2027-01-02', -18046, 'FAKE HARDWARE STORE'],
      ['2027-01-03', '2027-01-04', 1250, 'SAMPLE BOOKSTORE REFUND'],
    ]);
  });
});

describe('general PDF reader: savings over two pages, no column headings', async () => {
  const r = genericChequingPdf.parse(await load('general-pdf/edge-savings-two-pages.txt'));

  it('reads day/month dates by the period, a negative in parentheses, and the signs from the running balance', () => {
    expect(r.accountHint).toEqual({ institution: 'Other', kind: 'savings', mask: '9876' });
    expect(table(r)).toEqual([
      ['2026-02-03', null, -1000, 'SERVICE CHARGE'],
      ['2026-02-14', null, 50000, 'TRANSFER FROM CHEQUING'],
      ['2026-02-20', null, -50000, 'TRANSFER TO CHEQUING'],
      ['2026-02-28', null, 2234, 'INTEREST PAID'],
    ]);
    expect([r.openingBalanceCents, r.closingBalanceCents]).toEqual([500000, 501234]);
    expect(reconciles(r)).toBe(true);
  });
});

describe('general PDF reader: refuses what it cannot prove', () => {
  it('a statement that does not add up is refused, with the figures', async () => {
    const input = await load('general-pdf/malformed.txt');
    expect(() => genericChequingPdf.parse(input)).toThrow(/does not add up|not the closing balance/);
    expect(() => genericChequingPdf.parse(input)).toThrow(/nothing was stored/);
  });

  it('a statement with no balances is refused', async () => {
    const noBalances = spec('general-pdf/card-typical.txt')
      .split('\n')
      .filter((l) => !/Previous balance|New balance/.test(l))
      .join('\n');
    const bytes = makePdf(noBalances);
    const input = { bytes, filename: 'x.pdf', pdf: await extractPdfLayout(bytes) };
    expect(genericCreditCardPdf.detect(input).confidence).toBeLessThan(0.6);
    expect(() => genericCreditCardPdf.parse(input)).toThrow(/no opening balance/);
  });

  it('a TD card statement still goes to the TD parser', async () => {
    const input = await load('td-credit-card-pdf/typical.txt');
    expect(rankParsers(input)[0]?.parser.id).toBe('td-credit-card-pdf');
  });
});

describe('general PDF reader through ingest_statement', () => {
  it('stores a statement that adds up, marked as read by the general reader', async () => {
    const h = await createHarness({}, { clock: () => '2026-04-10T00:00:00.000Z' });
    const r = (await h.call('ingest_statement', { path: h.putStatement('march.pdf', makePdf(spec('general-pdf/chequing-typical.txt'))) })) as {
      status: string;
      balance_reconciles: boolean;
      transactions_inserted: number;
      warnings: { code: string }[];
    };
    expect(r.status).toBe('ok');
    expect(r.balance_reconciles).toBe(true);
    expect(r.transactions_inserted).toBe(7);
    expect(r.warnings.map((w) => w.code)).toContain('general_pdf_reader');
  });

  it('stores nothing from one that does not, and says why', async () => {
    const h = await createHarness({}, { clock: () => '2026-04-10T00:00:00.000Z' });
    const msg = await h.callError('ingest_statement', { path: h.putStatement('march.pdf', makePdf(spec('general-pdf/malformed.txt'))) });
    expect(msg).toMatch(/nothing was stored/);
    expect(((await h.call('list_accounts', {})) as { accounts: unknown[] }).accounts).toEqual([]);
  });
});
