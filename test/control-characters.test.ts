/**
 * Control and invisible characters in a statement's text: removed or turned
 * into spaces before anything is keyed, categorized, masked or stored. They
 * would hide or reorder text in what the model reads (escape codes, bidi
 * overrides), break keyword rules ("PHAR<U+200B>MAPRIX" missed its health rule
 * and was shown unredacted), and split a card number so the rule-8 mask
 * missed it.
 */
import { describe, expect, it } from 'vitest';
import { cleanText, maskParseResult } from '../src/ingest/mask.js';
import { createHarness } from './helpers/harness.js';

describe('cleanText', () => {
  it.each([
    ['A\u0000B', 'A B'],
    ['C\u001b[31mD', 'C [31mD'],
    ['E‮FG', 'EFG'],
    ['PHAR​MAPRIX', 'PHARMAPRIX'],
    ['J­K', 'JK'],
    ['L﻿M', 'LM'],
    ['LINE\nBREAK', 'LINE BREAK'],
    ['ÉPICERIE'.normalize('NFD'), 'ÉPICERIE'],
    ['CAFÉ TORONTO ON', 'CAFÉ TORONTO ON'],
  ])('%j → %j', (raw, clean) => {
    expect(cleanText(raw)).toBe(clean);
  });

  it('a card number split by invisible characters is still masked (rule 8)', () => {
    const r = maskParseResult({
      rows: [{ txnDate: '2026-11-03', amountCents: -100, rawDescription: 'CARD 4500​1234­5678​9012' }],
      failedRows: [{ line: 2, raw: '4500​1234​5678​9012', reason: 'x' }],
      warnings: [],
    } as unknown as Parameters<typeof maskParseResult>[0]);
    expect(r.rows[0]?.rawDescription).toBe('CARD …9012');
    expect(r.failedRows[0]?.raw).toBe('…9012');
  });
});

describe('end to end', () => {
  it('a pharmacy name with a zero-width space is categorized and redacted', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', '11/03/2026,"PHAR​MAPRIX #123",25.00,,975.00\n11/04/2026,CAFE,4.50,,970.50\n'), bank: 'TD', format: 'chequing_csv' });
    expect(h.ctx.db.prepare("SELECT category FROM transactions WHERE amount_cents = -2500").pluck().get()).toBe('Pharmacy');
    expect(JSON.stringify(await h.call('query_transactions', { from: '2026-11-01', to: '2026-11-30' }))).not.toMatch(/PHAR/i);
  });
});
