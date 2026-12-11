/**
 * "É" can be one character (NFC) or E + a combining accent (NFD: some exports,
 * files that passed through macOS). The same row in either form is one
 * transaction: one natural key, one stored text.
 */
import { describe, expect, it } from 'vitest';
import { normalizeDescription } from '../src/ingest/natural-key.js';
import { createHarness } from './helpers/harness.js';

const csv = (merchant: string): string => `11/03/2026,${merchant},60.00,,940.00\n11/20/2026,CAFE,4.50,,935.50\n`;
const TD = { bank: 'TD', format: 'chequing_csv' };

describe('Unicode normalization forms', () => {
  it('normalizeDescription gives NFC and NFD the same text', () => {
    expect(normalizeDescription('Épicerie'.normalize('NFD'))).toBe(normalizeDescription('Épicerie'.normalize('NFC')));
  });

  it('an NFD copy of a stored NFC export matches it row for row and inserts nothing', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('a.csv', csv('ÉPICERIE'.normalize('NFC'))), ...TD });
    const r = (await h.call('ingest_statement', { path: h.putStatement('b.csv', csv('ÉPICERIE'.normalize('NFD'))), ...TD })) as Record<string, unknown>;
    expect(r).toMatchObject({ status: 'ok', transactions_inserted: 0, transactions_skipped_duplicate: 2 });
  });

  it('stores descriptions as NFC, so text filters and rules see one form', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('b.csv', csv('ÉPICERIE'.normalize('NFD'))), ...TD });
    const stored = h.ctx.db.prepare("SELECT raw_description FROM transactions WHERE amount_cents = -6000").pluck().get() as string;
    expect(stored).toBe(stored.normalize('NFC'));
    expect(stored.startsWith('ÉPICERIE'.normalize('NFC'))).toBe(true);
  });
});
