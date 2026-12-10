/**
 * RBC, Scotiabank, BMO, CIBC and Tangerine CSV parsers (tasks 4.3 / 4.5). All layouts are
 * PROVISIONAL (from memory); the fixtures are synthetic and follow the same
 * assumed layouts, so these tests pin behaviour, not the banks' real formats.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BANK_CSV_PARSERS } from '../../src/ingest/parsers/banks.js';
import { resolveParser } from '../../src/ingest/registry.js';
import type { ParserInput, StatementParser } from '../../src/ingest/types.js';
import type { IngestResult } from '../../src/ingest/pipeline.js';
import { createHarness } from '../helpers/harness.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'bank-csv');
const load = (path: string, filename = path.replace('/', '-')): ParserInput => ({ bytes: readFileSync(join(FIXTURES, path)), filename });
const byId = (id: string): StatementParser => {
  const p = BANK_CSV_PARSERS.find((x) => x.id === id);
  if (!p) throw new Error(id);
  return p;
};

interface Case {
  file: string;
  parser: string;
  hint: object;
  amounts: number[];
  firstDescription: string;
  period: { from: string; to: string };
}

const TYPICAL: Case[] = [
  { file: 'rbc/chequing.csv', parser: 'rbc-chequing-csv', hint: { institution: 'RBC', kind: 'chequing', mask: '0000' }, amounts: [215000, -8745, -64025, -50000], firstDescription: 'PAYROLL SAMPLE EMPLOYER', period: { from: '2026-11-01', to: '2026-11-12' } },
  { file: 'rbc/visa.csv', parser: 'rbc-credit-card-csv', hint: { institution: 'RBC', kind: 'credit_card', mask: '0001' }, amounts: [-1699, -3450, 3450, 64025], firstDescription: 'EXAMPLE STREAMING SVC', period: { from: '2026-11-20', to: '2026-11-25' } },
  { file: 'scotiabank/chequing.csv', parser: 'scotiabank-chequing-csv', hint: { institution: 'Scotiabank', kind: 'chequing' }, amounts: [215000, -8745, -64025, -1695], firstDescription: 'Deposit PAYROLL SAMPLE EMPLOYER', period: { from: '2026-11-01', to: '2026-11-30' } },
  { file: 'scotiabank/card.csv', parser: 'scotiabank-credit-card-csv', hint: { institution: 'Scotiabank', kind: 'credit_card' }, amounts: [-1699, 64025, -1240], firstDescription: 'EXAMPLE STREAMING SVC', period: { from: '2026-11-20', to: '2026-12-01' } },
  { file: 'bmo/chequing.csv', parser: 'bmo-chequing-csv', hint: { institution: 'BMO', kind: 'chequing', mask: '0000' }, amounts: [215000, -8745, -64025], firstDescription: '[DN]PAYROLL SAMPLE EMPLOYER', period: { from: '2026-11-01', to: '2026-11-10' } },
  { file: 'bmo/mastercard.csv', parser: 'bmo-credit-card-csv', hint: { institution: 'BMO', kind: 'credit_card', mask: '0000' }, amounts: [-1699, 50000, -2375], firstDescription: 'EXAMPLE STREAMING SVC', period: { from: '2026-11-20', to: '2026-11-30' } },
  { file: 'cibc/chequing.csv', parser: 'cibc-chequing-csv', hint: { institution: 'CIBC', kind: 'chequing' }, amounts: [215000, -8745, -64025], firstDescription: 'PAYROLL SAMPLE EMPLOYER', period: { from: '2026-11-01', to: '2026-11-10' } },
  { file: 'cibc/visa.csv', parser: 'cibc-credit-card-csv', hint: { institution: 'CIBC', kind: 'credit_card', mask: '0000' }, amounts: [-1699, 64025, -1240], firstDescription: 'EXAMPLE STREAMING SVC', period: { from: '2026-11-20', to: '2026-12-01' } },
  { file: 'tangerine/chequing.csv', parser: 'tangerine-chequing-csv', hint: { institution: 'Tangerine', kind: 'chequing' }, amounts: [215000, -8745, -64025, 42], firstDescription: 'PAYROLL SAMPLE EMPLOYER Direct Deposit', period: { from: '2026-11-01', to: '2026-11-30' } },
  { file: 'tangerine/edge-quoted.csv', parser: 'tangerine-chequing-csv', hint: { institution: 'Tangerine', kind: 'chequing' }, amounts: [-450, 10000, -450, 0], firstDescription: 'SAMPLE CAFE, KING ST Interac Purchase', period: { from: '2026-12-01', to: '2026-12-31' } },
];

describe.each(TYPICAL)('$parser: $file', (c) => {
  const input = load(c.file);
  const r = byId(c.parser).parse(input);

  it('is picked unambiguously from every registered parser', () => {
    const res = resolveParser(input, {});
    expect(res.kind === 'ok' ? res.parser.id : res).toBe(c.parser);
  });

  it('normalizes signs (money out negative), keeps only the last 4 digits, derives the period', () => {
    expect(r.accountHint).toEqual(c.hint);
    expect(r.rows.map((x) => x.amountCents)).toEqual(c.amounts);
    expect(r.rows[0]?.rawDescription).toBe(c.firstDescription);
    expect(r.period).toEqual(c.period);
    expect(r.failedRows).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/XXXX/);
  });

  it('has no balances, so reconciliation is not possible', () => {
    expect([r.openingBalanceCents, r.closingBalanceCents, r.reconciliation]).toEqual([null, null, 'not_possible']);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot(`../golden/bank-csv/${c.file.replace('.csv', '.json')}`);
  });
});

describe('edge cases', () => {
  it('BMO card keeps the posting date when it differs from the transaction date', () => {
    const r = byId('bmo-credit-card-csv').parse(load('bmo/mastercard.csv'));
    expect(r.rows.map((x) => x.postedDate ?? null)).toEqual(['2026-11-21', null, '2026-12-02']);
  });

  it('RBC chequing parser refuses a card file and the card parser a chequing file', () => {
    expect(byId('rbc-chequing-csv').detect(load('rbc/visa.csv')).confidence).toBe(0);
    expect(byId('rbc-credit-card-csv').detect(load('rbc/chequing.csv')).confidence).toBe(0);
  });

  it('a file with several accounts is refused rather than merged', () => {
    const text = readFileSync(join(FIXTURES, 'rbc/chequing.csv'), 'utf8') + 'Chequing,00000-0009,11/13/2026,,"OTHER","",-1.00,\n';
    expect(() => byId('rbc-chequing-csv').parse({ bytes: Buffer.from(text), filename: 'x.csv' })).toThrow(/2 accounts \(ending 0000, 0009\)/);
  });

  it('Tangerine: quoted names keep their commas and quotes; no other bank claims the file', () => {
    const r = byId('tangerine-chequing-csv').parse(load('tangerine/edge-quoted.csv'));
    expect(r.rows[1]?.rawDescription).toBe('INTERNET DEPOSIT FROM "EXAMPLE" Transfer');
    for (const p of BANK_CSV_PARSERS) if (p.id !== 'tangerine-chequing-csv') expect(p.detect(load('tangerine/chequing.csv')).confidence).toBe(0);
    expect(resolveParser(load('tangerine/chequing.csv'), {}, BANK_CSV_PARSERS)).toMatchObject({ kind: 'ok', parser: { id: 'tangerine-chequing-csv' } });
  });

  it('an RBC file mixing chequing and card rows is refused', () => {
    const text = readFileSync(join(FIXTURES, 'rbc/chequing.csv'), 'utf8') + 'Visa,4500XXXXXXXX0000,11/13/2026,,"OTHER","",-1.00,\n';
    expect(() => byId('rbc-chequing-csv').parse({ bytes: Buffer.from(text), filename: 'x.csv' })).toThrow(/mixes account types/);
  });
});

const MALFORMED: { file: string; parser: string; good: number; failed: [number, RegExp][] }[] = [
  { file: 'rbc/malformed.csv', parser: 'rbc-chequing-csv', good: 1, failed: [[3, /invalid date/], [4, /blank amount/], [5, /./]] },
  { file: 'scotiabank/malformed.csv', parser: 'scotiabank-credit-card-csv', good: 1, failed: [[2, /invalid date/], [3, /blank amount/]] },
  { file: 'bmo/malformed.csv', parser: 'bmo-chequing-csv', good: 1, failed: [[3, /invalid date/], [4, /invalid date/], [5, /blank amount/]] },
  { file: 'cibc/malformed.csv', parser: 'cibc-chequing-csv', good: 1, failed: [[2, /exactly one/], [3, /exactly one/], [4, /invalid date/]] },
  { file: 'tangerine/malformed.csv', parser: 'tangerine-chequing-csv', good: 1, failed: [[3, /invalid date/], [4, /blank amount/], [5, /not a money amount/]] },
];

describe.each(MALFORMED)('$parser: malformed', (c) => {
  const r = byId(c.parser).parse(load(c.file));
  it('keeps good rows and reports each bad one with its line and reason', () => {
    expect(r.rows).toHaveLength(c.good);
    expect(r.failedRows.map((f) => f.line)).toEqual(c.failed.map(([l]) => l));
    c.failed.forEach(([, re], i) => expect(r.failedRows[i]?.reason).toMatch(re));
  });
  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot(`../golden/bank-csv/${c.file.replace('.csv', '.json')}`);
  });
});

describe('bank CSV through ingest_statement', () => {
  it('ingests with no reconciliation flag and dedups a re-download', async () => {
    const h = await createHarness();
    const bytes = readFileSync(join(FIXTURES, 'cibc/visa.csv'));
    const first = (await h.call('ingest_statement', { path: h.putStatement('cibc-visa.csv', bytes) })) as Extract<IngestResult, { status: 'ok' }>;
    expect(first).toMatchObject({ account_id: 'cibc-credit-card-0000', balance_reconciles: null, transactions_inserted: 3 });
    const again = Buffer.concat([bytes, Buffer.from('2026-12-02,SAMPLE BISTRO,23.75,,4500********0000\n')]);
    const second = (await h.call('ingest_statement', { path: h.putStatement('cibc-visa-2.csv', again) })) as Extract<IngestResult, { status: 'ok' }>;
    expect(second).toMatchObject({ transactions_inserted: 1, transactions_skipped_duplicate: 3 });
  });
});
