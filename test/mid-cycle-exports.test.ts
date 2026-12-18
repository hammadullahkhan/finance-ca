/**
 * A card downloaded part-way through its cycle and again later: the first file
 * stops in the middle of a day, so whole days never match. The running balance
 * says which rows are already stored (src/ingest/align.ts). All data invented.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../src/store/db.js';
import { createHarness, type Harness } from './helpers/harness.js';

type Line = [date: string, desc: string, cents: number];
function card(openingOwed: number, lines: Line[]): string {
  let owed = openingOwed;
  const f = (c: number): string => (c / 100).toFixed(2);
  return lines
    .map(([d, desc, c]) => {
      owed -= c;
      return `${d},${desc},${c < 0 ? f(-c) : ''},${c > 0 ? f(c) : ''},${f(owed)}\n`;
    })
    .reverse()
    .join('');
}
// In posting order: the bookshop purchase of the 9th posts after one of the 10th.
const MONTH: Line[] = [
  ['2026-03-02', 'FAKE GROCER', -3000],
  ['2026-03-10', 'SAMPLE FUEL', -4000],
  ['2026-03-09', 'SAMPLE BOOKS', -2500],
  ['2026-03-10', 'SAMPLE COFFEE CO', -500],
  ['2026-03-20', 'PAYMENT - THANK YOU', 5000],
];
const ingest = (h: Harness, name: string, csv: string, more: object = {}): Promise<{ status: string; batch_id?: string }> =>
  h.call('ingest_statement', { path: h.putStatement(name, csv), bank: 'TD', format: 'credit_card_csv', ...more }) as Promise<{ status: string; batch_id?: string }>;
const total = (h: Harness): unknown => h.ctx.db.prepare('SELECT COUNT(*) AS n, SUM(amount_cents) AS c FROM transactions').get();
const ALL = { n: 5, c: -5000 };

describe('a card downloaded mid-cycle and again later', () => {
  it.each([['part first', true], ['whole first', false]])('stores every purchase once, %s, and either file can go', async (_name, partFirst) => {
    const part = card(10000, MONTH.slice(0, 2));
    const whole = card(10000, MONTH);
    const h = await createHarness();
    const a = await ingest(h, 'a.csv', partFirst ? part : whole);
    const b = await ingest(h, 'b.csv', partFirst ? whole : part);
    expect(b).toMatchObject({ status: 'ok', balance_reconciles: true, transactions_inserted: partFirst ? 3 : 0, transactions_skipped_duplicate: 2 });
    expect(total(h)).toEqual(ALL);
    await h.call('remove_stored_data', { batch_id: partFirst ? a.batch_id : b.batch_id, dry_run: false });
    expect(total(h)).toEqual(ALL);
  });

  it('removing the whole month leaves exactly the rows of the part', async () => {
    const h = await createHarness();
    const whole = await ingest(h, 'whole.csv', card(10000, MONTH));
    await ingest(h, 'part.csv', card(10000, MONTH.slice(0, 2)));
    expect(await h.call('remove_stored_data', { batch_id: whole.batch_id })).toMatchObject({ transactions_removed: 3, transactions_kept: 2 });
    await h.call('remove_stored_data', { batch_id: whole.batch_id, dry_run: false });
    expect(total(h)).toEqual({ n: 2, c: -7000 });
  });

  it('is refused when the bank worded a shared row differently, or the file is another card at the same balance', async () => {
    const h = await createHarness();
    await ingest(h, 'part.csv', card(10000, MONTH.slice(0, 2)));
    const reworded = MONTH.map(([d, t, c]): Line => [d, t === 'SAMPLE FUEL' ? 'SAMPLE FUEL STATION' : t, c]);
    expect((await ingest(h, 'reworded.csv', card(10000, reworded))).status).toBe('period_overlap');
    const other: Line[] = [['2026-02-10', 'FAKE DINER', -900], ['2026-03-10', 'FAKE CINEMA', -1600], ['2026-03-28', 'FAKE DINER', -700]];
    expect((await ingest(h, 'other.csv', card(17000, other))).status).toBe('period_overlap');
    expect(total(h)).toEqual({ n: 2, c: -7000 });
  });

  it('a database from before shared rows were recorded gets them on upgrade', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'mcf-m10-')), 'finance.db');
    const h = await createHarness({}, { dbPath });
    await ingest(h, 'a.csv', card(10000, [...MONTH.slice(0, 1), ['2026-03-05', 'SAMPLE BOOKS', -100]]));
    await ingest(h, 'b.csv', card(10000, [...MONTH.slice(0, 1), ['2026-03-05', 'SAMPLE BOOKS', -100], ['2026-03-20', 'SAMPLE FUEL', -200]]));
    const db = h.ctx.db;
    const before = db.prepare('SELECT * FROM shared_rows ORDER BY transaction_id').all();
    expect(before).toHaveLength(2);
    db.exec(`DROP TABLE shared_rows; DROP TABLE batch_pages; DROP TABLE documents; DROP TABLE document_files; ALTER TABLE income_slips DROP COLUMN person; ALTER TABLE income_slips DROP COLUMN rpp_cents; ALTER TABLE income_slips DROP COLUMN union_dues_cents; UPDATE schema_meta SET value = '9' WHERE key = 'schema_version'`);
    db.close();
    const after = openDatabase(dbPath);
    expect(after.prepare('SELECT * FROM shared_rows ORDER BY transaction_id').all()).toEqual(before);
    after.close();
  });
});
