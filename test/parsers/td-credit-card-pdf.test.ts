import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractPdfLayout, groupLines } from '../../src/ingest/pdf/layout.js';
import { tdCreditCardPdf } from '../../src/ingest/parsers/td-credit-card-pdf.js';
import type { IngestResult } from '../../src/ingest/pipeline.js';
import type { ParseResult, ParserInput } from '../../src/ingest/types.js';
import { sumCents } from '../../src/money.js';
import { createHarness } from '../helpers/harness.js';
import { makePdf } from '../helpers/make-pdf.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures', 'td-credit-card-pdf');
const pdfOf = (name: string): Buffer => makePdf(readFileSync(join(FIXTURES, name), 'utf8'));
const load = async (name: string): Promise<ParserInput> => {
  const bytes = pdfOf(name);
  return { bytes, filename: name.replace('.txt', '.pdf'), pdf: await extractPdfLayout(bytes) };
};
const reconciles = (r: ParseResult): boolean =>
  r.openingBalanceCents !== null && r.closingBalanceCents !== null && r.openingBalanceCents + sumCents(r.rows.map((x) => x.amountCents)) === r.closingBalanceCents;

describe('pdf layout (4.1)', () => {
  it('extracts lines top to bottom with column cells', async () => {
    const { lines, pages } = (await load('typical.txt')).pdf ?? { lines: [], pages: 0 };
    expect(pages).toBe(1);
    const row = lines.find((l) => l.text.startsWith('OCT 17'));
    expect(row?.cells.map((c) => c.text)).toEqual(['OCT 17', 'OCT 18', 'EXAMPLE STREAMING SVC', '$16.99']);
    expect(lines.findIndex((l) => l.text.startsWith('STATEMENT PERIOD'))).toBeLessThan(lines.findIndex((l) => l.text.startsWith('OCT 17')));
  });

  it('groups items on a shared baseline and splits cells at column gaps', () => {
    const it = (x: number, y: number, text: string): { x: number; right: number; y: number; size: number; text: string } => ({ x, right: x + text.length * 5, y, size: 9, text });
    const lines = groupLines([it(300, 100.5, '$5.00'), it(50, 100, 'OCT'), it(67, 100, '17'), it(50, 120, 'NEXT')], 1);
    expect(lines.map((l) => l.cells.map((c) => c.text))).toEqual([['OCT 17', '$5.00'], ['NEXT']]);
  });

  it('refuses a corrupt file', async () => {
    await expect(extractPdfLayout(Buffer.from('%PDF-1.4\nnot really a pdf'))).rejects.toThrow();
  });
});

describe('td-credit-card-pdf: typical', async () => {
  const input = await load('typical.txt');
  const r = tdCreditCardPdf.parse(input);

  it('is detected as a TD card statement', () => {
    expect(tdCreditCardPdf.detect(input).confidence).toBe(0.9);
  });

  it('reads the printed period, last 4 only, owed balances as negative, and reconciles', () => {
    expect(r.period).toEqual({ from: '2026-10-16', to: '2026-11-15' });
    expect(r.periodSource).toBe('statement');
    expect(r.accountHint).toEqual({ institution: 'TD', kind: 'credit_card', mask: '0000' });
    expect([r.openingBalanceCents, r.closingBalanceCents]).toEqual([-64025, -33682]);
    expect(reconciles(r)).toBe(true);
    expect(r.failedRows).toEqual([]);
  });

  it('purchases negative, payments and refunds positive, posting date kept', () => {
    expect(r.rows.map((x) => [x.txnDate, x.postedDate ?? null, x.amountCents, x.rawDescription])).toEqual([
      ['2026-10-17', '2026-10-18', -1699, 'EXAMPLE STREAMING SVC'],
      ['2026-10-22', '2026-10-23', -3450, 'SAMPLE BOOKSTORE TORONTO ON'],
      ['2026-10-25', null, 64025, 'PAYMENT - THANK YOU'],
      ['2026-10-28', '2026-10-29', 3450, 'SAMPLE BOOKSTORE TORONTO ON'],
      ['2026-11-09', '2026-11-10', -31983, 'FAKE HARDWARE STORE'],
    ]);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-credit-card-pdf/typical.json');
  });
});

describe('td-credit-card-pdf: edge (year end, two pages, notes, CR)', async () => {
  const r = tdCreditCardPdf.parse(await load('edge-year-end.txt'));

  it('dates December rows in the earlier year and skips note lines', () => {
    expect(r.rows.map((x) => [x.txnDate, x.postedDate ?? null, x.amountCents])).toEqual([
      ['2026-12-20', '2026-12-21', -5000],
      ['2026-12-31', '2027-01-02', -100000],
      ['2027-01-03', '2027-01-04', -1659],
      ['2027-01-08', null, 500],
    ]);
    expect(r.rows[0]?.rawDescription).toBe('SAMPLE BISTRO (MONTREAL)');
    expect([r.openingBalanceCents, r.closingBalanceCents]).toEqual([0, -106159]);
    expect(reconciles(r)).toBe(true);
    expect(r.accountHint).toEqual({ institution: 'TD', kind: 'credit_card' });
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-credit-card-pdf/edge-year-end.json');
  });
});

describe('td-credit-card-pdf: malformed', async () => {
  const r = tdCreditCardPdf.parse(await load('malformed.txt'));

  it('keeps the good row, reports bad rows, and cannot reconcile without a closing balance', () => {
    expect(r.rows.map((x) => x.amountCents)).toEqual([-1699]);
    expect(r.failedRows.map((f) => f.reason)).toEqual([
      'invalid transaction date "OCT 32"',
      'invalid amount "$1x.00"',
      'expected transaction date, posting date, description, amount',
    ]);
    expect(r.closingBalanceCents).toBeNull();
    expect(r.warnings.map((w) => w.code)).toEqual(['missing_closing_balance']);
    expect(reconciles(r)).toBe(false);
  });

  it('refuses a PDF with no text layer and one with no statement period', () => {
    expect(() => tdCreditCardPdf.parse({ bytes: Buffer.from(''), filename: 'x.pdf', pdf: { pages: 1, lines: [] } })).toThrow(/OCR is not supported/);
    expect(() => tdCreditCardPdf.parse({ bytes: Buffer.from(''), filename: 'x.pdf', pdf: groupLinesInput('NEW BALANCE') })).toThrow(/STATEMENT PERIOD/);
  });

  it('matches the golden file', async () => {
    await expect(JSON.stringify(r, null, 2) + '\n').toMatchFileSnapshot('../golden/td-credit-card-pdf/malformed.json');
  });
});

function groupLinesInput(text: string): { pages: number; lines: ReturnType<typeof groupLines> } {
  return { pages: 1, lines: groupLines([{ x: 50, right: 150, y: 10, size: 9, text }], 1) };
}

describe('PDF through ingest_statement', () => {
  it('extracts, detects, parses and reconciles a TD card PDF', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('td-visa-2026-11.pdf', pdfOf('typical.txt')) })) as Extract<IngestResult, { status: 'ok' }>;
    expect(r).toMatchObject({ status: 'ok', account_id: 'td-credit-card-0000', balance_reconciles: true, transactions_inserted: 5 });
  });

  it('a corrupt PDF is refused with the reason', async () => {
    const h = await createHarness();
    const path = h.putStatement('broken.pdf', '%PDF-1.4\ngarbage');
    expect(await h.callError('ingest_statement', { path })).toMatch(/could not read the text of broken\.pdf/);
  });

  it('the same PDF ingested twice at once (parallel tool calls) lands once; the other call says already_ingested', async () => {
    const h = await createHarness();
    const a = h.putStatement('a/td-visa.pdf', pdfOf('typical.txt'));
    const b = h.putStatement('b/td-visa.pdf', pdfOf('typical.txt')); // same bytes, other path
    const results = (await Promise.all([a, b, a].map((path) => h.call('ingest_statement', { path })))) as IngestResult[];
    expect(results.map((r) => r.status).sort()).toEqual(['already_ingested', 'already_ingested', 'ok']);
    const ok = results.find((r) => r.status === 'ok') as Extract<IngestResult, { status: 'ok' }>;
    for (const r of results) if (r.status === 'already_ingested') expect(r.batch_id).toBe(ok.batch_id);
    expect(h.ctx.db.prepare('SELECT COUNT(*) AS n FROM transactions').get()).toEqual({ n: 5 });
  });

  it('two different PDFs for the same period at once: the second is held by the overlap guard, not double-counted', async () => {
    const h = await createHarness();
    const original = readFileSync(join(FIXTURES, 'typical.txt'), 'utf8');
    const a = h.putStatement('a.pdf', makePdf(original));
    const b = h.putStatement('b.pdf', makePdf(`${original}\n`)); // different bytes, same statement
    const results = (await Promise.all([a, b].map((path) => h.call('ingest_statement', { path })))) as IngestResult[];
    expect(results.map((r) => r.status).sort()).not.toEqual(['ok', 'ok']);
    expect(h.ctx.db.prepare('SELECT COUNT(*) AS n FROM transactions').get()).toEqual({ n: 5 });
  });
});
