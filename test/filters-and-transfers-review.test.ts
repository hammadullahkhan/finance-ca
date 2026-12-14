/** Filters, refunds, bills and transfers that answered wrong or silently empty (review of 2026-12-13). All data invented. */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

type Line = [date: string, text: string, cents: number];
async function put(h: Harness, name: string, format: 'chequing_csv' | 'credit_card_csv', lines: Line[], opts: Record<string, unknown> = {}): Promise<void> {
  let bal = 100000;
  const f = (c: number): string => (c / 100).toFixed(2);
  const csv = lines.map(([d, t, c]) => {
    bal += format === 'credit_card_csv' ? -c : c;
    return `${d},${t},${c < 0 ? f(-c) : ''},${c > 0 ? f(c) : ''},${f(bal)}\n`;
  });
  expect(await h.call('ingest_statement', { path: h.putStatement(name, csv.join('')), bank: 'TD', format, ...opts })).toMatchObject({ status: 'ok' });
}
const R = { from: '2026-10-01', to: '2026-10-31' };
interface Summary { grand_total_cents: number; refunds_not_counted?: { total_cents: number; txn_count: number } | null }

async function shop(): Promise<Harness> {
  const h = await createHarness();
  await put(h, 'a.csv', 'chequing_csv', [
    ['2026-10-01', 'SAMPLE THINGS', -1111],
    ['2026-10-05', 'WALMART #12', -9000],
    ['2026-10-09', 'WALMART #12', 2500],
    ['2026-10-10', 'VIDEOTRON MTL', -6000],
    ['2026-10-12', 'COEUR ET ŒUF', -1300],
    ['2026-10-31', 'SAMPLE THINGS', -2222],
  ]);
  return h;
}

describe('filters', () => {
  it('Uncategorized, the name the summary prints, can be filtered by', async () => {
    const h = await shop();
    expect(((await h.call('get_spending_summary', { ...R, group_by: 'month', categories: ['Uncategorized'] })) as Summary).grand_total_cents).toBe(-4633);
    expect(await h.call('query_transactions', { ...R, categories: ['Uncategorized', 'Shopping'] })).toMatchObject({ total_matching: 5 });
    const tree = (await h.call('list_categories')) as { categories: { children: { name: string; txn_count: number }[] }[] };
    expect(tree.categories.flatMap((c) => c.children).find((c) => c.name === 'Uncategorized')?.txn_count).toBe(3);
  });
  it('a category that does not exist is refused, not answered with zero', async () => {
    const h = await shop();
    for (const c of ['shopping']) {
      for (const [tool, extra] of [['query_transactions', {}], ['get_spending_summary', { group_by: 'month' }]] as const)
        expect(await h.callError(tool, { ...R, ...extra, categories: [c] })).toMatch(/Shopping/);
    }
  });
  it('an account that does not exist, or a range that runs backwards, is refused', async () => {
    const h = await shop();
    for (const [tool, extra] of [['query_transactions', {}], ['get_spending_summary', { group_by: 'month' }], ['get_cash_flow', {}]] as const) {
      expect(await h.callError(tool, { ...R, ...extra, account_ids: ['nope'] })).toMatch(/nope/);
      expect(await h.callError(tool, { from: '2026-10-31', to: '2026-10-01', ...extra })).toMatch(/after/);
    }
  });
  it.each([['videotron', 1], ['Vidéotron', 1], ['œuf', 1], ['walmart #12', 2]])('text search finds %s', async (text, n) => {
    const h = await shop();
    expect(await h.call('query_transactions', { ...R, merchant_contains: text })).toMatchObject({ total_matching: n });
  });
});

describe('refunds in a spending total', () => {
  it('are named beside a money-out total that leaves them out', async () => {
    const h = await shop();
    const s = (await h.call('get_spending_summary', { ...R, group_by: 'category', categories: ['Shopping'] })) as Summary;
    expect(s).toMatchObject({ grand_total_cents: -9000, refunds_not_counted: { total_cents: 2500, txn_count: 1 } });
  });
});

describe('bills', () => {
  it('include a sub-category the user added under a bill group', async () => {
    const h = await shop();
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Sample Things', category: 'Storage Unit', create_category: true, parent: 'Housing' });
    const r = (await h.call('get_bills', R)) as { bills: { category: string }[] };
    expect(r.bills.map((b) => b.category).sort()).toEqual(['Storage Unit', 'Utilities']);
  });
});

describe('equal transfers close together', () => {
  const savings = { account_id: 'td-savings' };
  const unmatched = async (h: Harness): Promise<string[]> =>
    ((await h.call('query_transactions', { ...R, min_amount_cents: 70000, max_amount_cents: 70000 })) as { transactions: { raw_description: string; transfer_pair_id: string | null }[] }).transactions
      .filter((t) => t.transfer_pair_id === null)
      .map((t) => t.raw_description)
      .sort();

  it('an e-transfer to a person does not stand in the way of a move between two TD accounts', async () => {
    const h = await createHarness();
    await put(h, 'a.csv', 'chequing_csv', [['2026-10-01', 'SAMPLE THINGS', -1111], ['2026-10-10', 'AB123 TFR-TO …0001', -70000], ['2026-10-12', 'SEND E-TFR ***aB1', -70000], ['2026-10-31', 'SAMPLE THINGS', -2222]]);
    await put(h, 's.csv', 'chequing_csv', [['2026-10-02', 'OTHER THINGS', -1112], ['2026-10-10', 'AB123 TFR-FR …0002', 70000], ['2026-10-30', 'OTHER THINGS', -2223]], savings);
    expect(await unmatched(h)).toEqual(['SEND E-TFR ***aB1']);
  });

  it('an uneven number of rows stays unmatched: which one is missing is not known', async () => {
    const h = await createHarness();
    await put(h, 'a.csv', 'chequing_csv', [['2026-10-01', 'SAMPLE THINGS', -1111], ['2026-10-10', 'AB123 TFR-TO …0001', -70000], ['2026-10-12', 'CD456 TFR-TO …0001', -70000], ['2026-10-31', 'SAMPLE THINGS', -2222]]);
    await put(h, 's.csv', 'chequing_csv', [['2026-10-02', 'OTHER THINGS', -1112], ['2026-10-11', 'AB123 TFR-FR …0002', 70000], ['2026-10-30', 'OTHER THINGS', -2223]], savings);
    expect(await unmatched(h)).toHaveLength(3);
  });

  it('a database from an earlier version is paired again when it is opened', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'mcf-pairs-')), 'f.db');
    const h = await createHarness({}, { dbPath });
    await put(h, 'a.csv', 'chequing_csv', [['2026-10-01', 'SAMPLE THINGS', -1111], ['2026-10-10', 'AB123 TFR-TO …0001', -70000], ['2026-10-31', 'SAMPLE THINGS', -2222]]);
    await put(h, 's.csv', 'chequing_csv', [['2026-10-02', 'OTHER THINGS', -1112], ['2026-10-10', 'AB123 TFR-FR …0002', 70000], ['2026-10-30', 'OTHER THINGS', -2223]], savings);
    h.ctx.db.exec(`UPDATE transactions SET transfer_pair_id = NULL; UPDATE schema_meta SET value = 'older' WHERE key = 'merchant_fingerprint'`);
    h.ctx.db.close();
    const again = await createHarness({}, { dbPath });
    expect(await unmatched(again)).toEqual([]);
    again.ctx.db.close();
  });

  it('two card payments of one amount in three days pair with the two credits on the card', async () => {
    const h = await createHarness();
    await put(h, 'a.csv', 'chequing_csv', [['2026-10-01', 'SAMPLE THINGS', -1111], ['2026-10-10', 'AB123 TFR-TO C/C', -50000], ['2026-10-12', 'CD456 TFR-TO C/C', -50000], ['2026-10-31', 'SAMPLE THINGS', -2222]]);
    await put(h, 'c.csv', 'credit_card_csv', [['2026-10-01', 'SAMPLE THINGS', -60000], ['2026-10-10', 'PAYMENT - THANK YOU', 50000], ['2026-10-12', 'PAYMENT - THANK YOU', 50000], ['2026-10-31', 'SAMPLE THINGS', -2223]]);
    const s = (await h.call('get_spending_summary', { ...R, group_by: 'month' })) as { transfers_excluded: { other_side_not_stored: { txn_count: number } } };
    expect(s.transfers_excluded.other_side_not_stored.txn_count).toBe(0);
    expect(await h.call('get_coverage_gaps', R)).toMatchObject({ accounts_not_on_file: [] });
    const q = (await h.call('query_transactions', { ...R, min_amount_cents: 50000, max_amount_cents: 50000 })) as { transactions: { id: string; date: string; transfer_pair_id: string }[] };
    for (const t of q.transactions) expect(q.transactions.find((x) => x.id === t.transfer_pair_id)).toMatchObject({ date: t.date, transfer_pair_id: t.id });
  });
});
