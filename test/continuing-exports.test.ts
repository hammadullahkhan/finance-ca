/**
 * Card downloads are cut by posting date but list the purchase date, so two
 * back-to-back files share dates and no transactions (continues.ts). They must
 * both be stored in full, in either order, and a real overlap must still be
 * refused: CLAUDE.md rule 9. All data is invented.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

type Line = [date: string, desc: string, cents: number]; // cents: negative = purchase
interface Result {
  status: string;
  transactions_inserted?: number;
  balance_reconciles?: boolean;
  warnings?: { code: string }[];
}

/** TD card CSV, newest first; the balance is the amount owing. */
function card(openingOwed: number, lines: Line[]): string {
  let owed = openingOwed;
  const f = (c: number): string => (c / 100).toFixed(2);
  return lines
    .map(([d, desc, c]) => {
      owed -= c;
      const [y, m, day] = d.split('-');
      return `${String(m)}/${String(day)}/${String(y)},${desc},${c < 0 ? f(-c) : ''},${c > 0 ? f(c) : ''},${f(owed)}\n`;
    })
    .reverse()
    .join('');
}

// First cycle owes 100.00 → 160.00; second opens at 160.00 with purchases made before the first ended.
const FIRST: Line[] = [['2026-03-10', 'FAKE GROCER', -3000], ['2026-04-02', 'SAMPLE COFFEE CO', -500], ['2026-04-04', 'SAMPLE BOOKS', -2500]];
const SECOND: Line[] = [['2026-04-02', 'SAMPLE COFFEE CO', -500], ['2026-04-03', 'SAMPLE FUEL', -4000], ['2026-04-20', 'FAKE GROCER', -1500]];

const ingest = (h: Harness, name: string, csv: string): Promise<Result> =>
  h.call('ingest_statement', { path: h.putStatement(name, csv), bank: 'TD', format: 'credit_card_csv' }) as Promise<Result>;
const total = (h: Harness): unknown => h.ctx.db.prepare('SELECT COUNT(*) AS n, SUM(amount_cents) AS c FROM transactions').get();

describe('back-to-back card exports that share dates', () => {
  it.each([['in order', false], ['newest first', true]])('are both stored in full, %s', async (_n, reverse) => {
    const h = await createHarness();
    const files: [string, string][] = [['a.csv', card(10000, FIRST)], ['b.csv', card(16000, SECOND)]];
    if (reverse) files.reverse();
    expect((await ingest(h, ...(files[0] as [string, string]))).status).toBe('ok');
    const r = await ingest(h, ...(files[1] as [string, string]));
    expect(r).toMatchObject({ status: 'ok', transactions_inserted: 3, balance_reconciles: true });
    expect(r.warnings?.map((w) => w.code)).toContain('continues_stored_statement');
    // The identical coffee on the 2nd is in both cycles: two purchases.
    expect(total(h)).toEqual({ n: 6, c: -12000 });
  });

  it('a file filling the gap between two stored ones is stored in full', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', card(10000, FIRST));
    await ingest(h, 'c.csv', card(22000, [['2026-04-19', 'SAMPLE SHOES', -700], ['2026-05-10', 'FAKE GROCER', -900]]));
    expect(await ingest(h, 'b.csv', card(16000, SECOND))).toMatchObject({ status: 'ok', transactions_inserted: 3 });
    expect(total(h)).toEqual({ n: 8, c: -13600 });
  });

  it('is still refused when the balance does not carry on', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', card(10000, FIRST));
    expect((await ingest(h, 'b.csv', card(16100, SECOND))).status).toBe('period_overlap');
    expect(total(h)).toEqual({ n: 3, c: -6000 });
  });

  it('the same coffee bought twice on the cut day is two purchases when the balance says so', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', card(10000, [['2026-03-10', 'FAKE GROCER', -3000], ['2026-04-04', 'SAMPLE COFFEE CO', -210]]));
    const r = await ingest(h, 'b.csv', card(13210, [['2026-04-04', 'SAMPLE COFFEE CO', -210], ['2026-04-20', 'FAKE GROCER', -1500]]));
    expect(r).toMatchObject({ status: 'ok', transactions_inserted: 2 });
    expect(total(h)).toEqual({ n: 4, c: -4920 });
  });

  it('and one purchase when the later file opens with the balance before it', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', card(10000, [['2026-03-10', 'FAKE GROCER', -3000], ['2026-04-04', 'SAMPLE COFFEE CO', -210]]));
    const r = await ingest(h, 'b.csv', card(13000, [['2026-04-04', 'SAMPLE COFFEE CO', -210], ['2026-04-20', 'FAKE GROCER', -1500]]));
    expect(r).toMatchObject({ status: 'ok', transactions_inserted: 1, transactions_skipped_duplicate: 1 });
    expect(total(h)).toEqual({ n: 3, c: -4710 });
  });

  it('carries on from one stored file and contains another: the balance tells its look-alike row from the stored one', async () => {
    const h = await createHarness();
    await ingest(h, 'later.csv', card(14710, [['2026-05-10', 'SAMPLE BOOKS', -700], ['2026-05-20', 'SAMPLE BOOKS', -800]]));
    await ingest(h, 'a.csv', card(10000, [['2026-03-10', 'FAKE GROCER', -3000], ['2026-04-04', 'SAMPLE COFFEE CO', -210]]));
    const long = card(13210, [['2026-04-04', 'SAMPLE COFFEE CO', -210], ['2026-04-20', 'FAKE GROCER', -1290], ['2026-05-10', 'SAMPLE BOOKS', -700], ['2026-05-20', 'SAMPLE BOOKS', -800], ['2026-06-01', 'FAKE GROCER', -100]]);
    expect(await ingest(h, 'long.csv', long)).toMatchObject({ status: 'ok', transactions_inserted: 3, balance_reconciles: true });
    // 100.00 owed before the first file, 163.10 after the last row; the coffee of April 4 was bought twice.
    expect(total(h)).toEqual({ n: 7, c: -6310 });
    expect(h.ctx.db.prepare(`SELECT COUNT(*) FROM transactions WHERE txn_date = '2026-04-04'`).pluck().get()).toBe(2);
  });

  it('is still refused when both balances are zero and the shared days hold the same purchase', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', card(0, [['2026-03-10', 'FAKE GROCER', -3000], ['2026-04-02', 'SAMPLE COFFEE CO', -500], ['2026-04-04', 'PAYMENT - THANK YOU', 3500]]));
    const r = await ingest(h, 'b.csv', card(0, [['2026-04-02', 'SAMPLE COFFEE CO', -500], ['2026-04-20', 'FAKE GROCER', -1500]]));
    expect(r.status).toBe('period_overlap');
    expect(total(h)).toEqual({ n: 3, c: 0 });
  });

  it('a longer export of the same history is still deduplicated, not stored twice', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', card(10000, FIRST));
    expect(await ingest(h, 'long.csv', card(10000, [...FIRST, ['2026-04-20', 'FAKE GROCER', -1500]]))).toMatchObject({ status: 'ok', transactions_inserted: 1 });
    expect(total(h)).toEqual({ n: 4, c: -7500 });
  });
});

describe('a purchase is not a transfer', () => {
  it('an e-transfer of the same amount that week does not take a card purchase out of spending', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', card(10000, [['2026-03-25', 'SAMPLE CLOTHING', -2240], ['2026-03-26', 'FAKE GROCER', -3000], ['2026-03-28', 'SAMPLE BOOKS', -2500]]));
    await h.call('ingest_statement', { path: h.putStatement('chequing.csv', '03/27/2026,E-TRANSFER ***abc,,22.40,122.40\n'), bank: 'TD', format: 'chequing_csv' });
    expect(h.ctx.db.prepare(`SELECT COUNT(*) AS n FROM transactions WHERE transfer_pair_id IS NOT NULL`).get()).toEqual({ n: 0 });
    expect(h.ctx.db.prepare(`SELECT is_transfer AS t FROM transactions WHERE amount_cents = -2240`).get()).toEqual({ t: 0 });
  });

  it('an e-transfer to a person is not a move between own accounts; TRANSFER TO is', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', {
      path: h.putStatement('chequing.csv', '03/01/2026,INTERAC E-TRANSFER TO SAMPLE,10.00,,90.00\n03/02/2026,TRANSFER TO SAVINGS,20.00,,70.00\n'),
      bank: 'TD',
      format: 'chequing_csv',
    });
    expect(h.ctx.db.prepare('SELECT is_transfer AS t FROM transactions ORDER BY txn_date').all()).toEqual([{ t: 0 }, { t: 1 }]);
  });
});
