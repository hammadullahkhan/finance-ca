/**
 * A category for one transaction, and what spending totals leave out as
 * transfers: a rent e-transfer or a gift bought at a grocer must be fileable
 * without moving every other row of that payee, and money sent where no stored
 * account shows it must not vanish from the answer unsaid.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const CSV = [
  '11/01/2026,PAYROLL,,3000.00,3000.00',
  '11/02/2026,SEND E-TFR ***aB1,1200.00,,1800.00',
  '11/03/2026,SEND E-TFR ***cD2,50.00,,1750.00',
  '11/04/2026,FAKE GROCER #12,80.00,,1670.00',
  '11/05/2026,FAKE GROCER #12,300.00,,1370.00',
  '11/06/2026,TD VISA PAYMENT,200.00,,1170.00',
  '11/07/2026,AB123 TFR-TO C/C,100.00,,1070.00',
].join('\n');
const CARD = '11/06/2026,PAYMENT - THANK YOU,,200.00,0.00\n11/09/2026,SAMPLE BOOKS,20.00,,20.00\n';

interface Txn { id: string; amount_cents: number; category: string | null; is_transfer?: boolean; transfer_pair_id?: string | null }
const txns = async (h: Harness): Promise<Txn[]> => ((await h.call('query_transactions', { limit: 100 })) as { transactions: Txn[] }).transactions;
const byCents = async (h: Harness, cents: number): Promise<Txn> => {
  const t = (await txns(h)).find((x) => x.amount_cents === cents);
  if (!t) throw new Error(`no row of ${String(cents)}`);
  return { ...t, is_transfer: t.is_transfer ?? false, transfer_pair_id: t.transfer_pair_id ?? null }; // left out of a row when they do not apply
};
async function load(): Promise<Harness> {
  let tick = 0; // the newest rule wins, so each needs its own time
  const h = await createHarness({}, { clock: () => `2026-12-10T00:00:00.${String(tick++).padStart(3, '0')}Z` });
  await h.call('set_category_rule', { match_type: 'description_regex', pattern: 'E-TFR', category: 'Transfers' });
  await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'GROCER', category: 'Groceries' });
  expect(await h.call('ingest_statement', { path: h.putStatement('inbox/chq.csv', CSV), bank: 'TD', format: 'chequing_csv' })).toMatchObject({ status: 'ok' });
  expect(await h.call('ingest_statement', { path: h.putStatement('inbox/visa.csv', CARD), bank: 'TD', format: 'credit_card_csv' })).toMatchObject({ status: 'ok' });
  return h;
}
const total = async (h: Harness): Promise<number> => ((await h.call('get_spending_summary', { group_by: 'category' })) as { grand_total_cents: number }).grand_total_cents;

describe('set_category_rule with transaction_id', () => {
  it('files one e-transfer as rent: it joins spending, the other stays a transfer', async () => {
    const h = await load();
    const before = await total(h);
    const rent = await byCents(h, -120000);
    const r = await h.call('set_category_rule', { match_type: 'transaction_id', pattern: rent.id, category: 'Mortgage/Rent' });
    expect(r).toMatchObject({ transactions_affected: 1 });
    expect(await byCents(h, -120000)).toMatchObject({ category: 'Mortgage/Rent', is_transfer: false });
    expect(await byCents(h, -5000)).toMatchObject({ category: 'Transfers', is_transfer: true });
    expect(await total(h)).toBe(before - 120000);
  });

  it('wins over a newer merchant rule, survives recategorize and re-ingest, and is undone by its rule_id', async () => {
    const h = await load();
    const gift = await byCents(h, -30000);
    const { rule_id } = (await h.call('set_category_rule', { match_type: 'transaction_id', pattern: gift.id, category: 'Gifts', create_category: true })) as { rule_id: string };
    await h.call('set_category_rule', { match_type: 'merchant_exact', pattern: 'FAKE GROCER', category: 'Dining' });
    const check = async (big: string): Promise<void> => {
      expect([(await byCents(h, -30000)).category, (await byCents(h, -8000)).category]).toEqual([big, 'Dining']);
    };
    await check('Gifts');
    await h.call('recategorize', { dry_run: false });
    await check('Gifts');
    const batch = h.ctx.db.prepare(`SELECT batch_id FROM ingest_batches WHERE account_id = 'td-chequing'`).pluck().get() as string;
    await h.call('remove_stored_data', { batch_id: batch, dry_run: false });
    await h.call('ingest_statement', { path: 'statements/inbox/chq.csv', bank: 'TD', format: 'chequing_csv' });
    await check('Gifts');
    await h.call('remove_category_rule', { rule_id });
    await check('Dining');
  });

  it('a second category replaces the first; a paired transfer taken out frees its partner', async () => {
    const h = await load();
    const pay = await byCents(h, -20000);
    expect(pay.transfer_pair_id).not.toBeNull();
    for (const category of ['Groceries', 'Shopping']) await h.call('set_category_rule', { match_type: 'transaction_id', pattern: pay.id, category });
    expect(await byCents(h, -20000)).toMatchObject({ category: 'Shopping', is_transfer: false, transfer_pair_id: null });
    expect(await byCents(h, 20000)).toMatchObject({ category: 'Credit Card Payment', is_transfer: true, transfer_pair_id: null });
    const rules = (await h.call('list_categories', { include_rules: true })) as { user_rules: { match_type: string; pattern: string; category: string }[] };
    expect(rules.user_rules.filter((r) => r.match_type === 'transaction_id')).toMatchObject([{ pattern: pay.id, category: 'Shopping' }]);
  });

  it('refuses an id that is not stored, without echoing a long number', async () => {
    const h = await load();
    const err = await h.callError('set_category_rule', { match_type: 'transaction_id', pattern: '1234567890123', category: 'Shopping' });
    expect(err).toMatch(/^no transaction .*0123/);
    expect(err).not.toContain('1234567890123');
  });
});

describe('transfers_excluded', () => {
  const E = { money_out_cents: -125000, money_in_cents: 0, txn_count: 2 };
  it('tells the part no stored account shows from moves between stored accounts', async () => {
    const h = await load();
    const s = (await h.call('get_spending_summary', { group_by: 'month' })) as { transfers_excluded: unknown };
    // 200.00 to the stored card is matched; the e-transfers and the other card payment are not.
    expect(s.transfers_excluded).toEqual({
      total_cents: -155000,
      total_display: '-$1,550.00',
      txn_count: 4,
      other_side_not_stored: { money_out_cents: -135000, money_in_cents: 0, txn_count: 3, e_transfers: E },
    });
    const c = (await h.call('get_cash_flow')) as { transfers_excluded: object };
    expect(c.transfers_excluded).toMatchObject({ total_cents: -135000, txn_count: 5, other_side_not_stored: { money_out_cents: -135000, e_transfers: E } });
    expect(((await h.call('get_cash_flow', { include_transfers: true })) as { transfers_excluded: unknown }).transfers_excluded).toBeNull();
  });

  it('follows the filters of the total it belongs to', async () => {
    const h = await load();
    const of = async (args: object): Promise<number> => ((await h.call('get_spending_summary', { group_by: 'month', ...args })) as { transfers_excluded: { txn_count: number } }).transfers_excluded.txn_count;
    expect([await of({ from: '2026-11-03' }), await of({ account_ids: ['td-credit-card'] }), await of({ categories: ['Groceries'] })]).toEqual([3, 0, 0]);
  });
});
