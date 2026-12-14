/** Putting a category right: a misspelt name, the same shop filed twice, a rename, a merge. And answers that stay small. */
import { beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const CSV = ['11/02/2026,FAKE GRILL,40.00,,960.00', '11/03/2026,FAKE SOFAS,100.00,,860.00', '11/04/2026,E-TRANSFER ***abc,50.00,,810.00', '11/05/2026,FAKE GRILL,30.00,,780.00', ''].join('\n');
let h: Harness;
let tick = 0;
beforeEach(async () => {
  h = await createHarness({}, { clock: () => `2026-12-10T00:00:00.${String(tick++ % 1000).padStart(3, '0')}Z` });
  expect(await h.call('ingest_statement', { path: h.putStatement('inbox/chq.csv', CSV), bank: 'TD', format: 'chequing_csv' })).toMatchObject({ status: 'ok' });
});

interface Tree { user_rules_count: number; user_rules: { rule_id: string; pattern: string; category: string }[]; categories: { name: string; children: { name: string; txn_count: number }[] }[] }
const tree = async (): Promise<Tree> => (await h.call('list_categories', { include_rules: true })) as Tree;
const names = async (): Promise<string[]> => (await tree()).categories.flatMap((c) => [c.name, ...c.children.map((k) => k.name)]);
const file = (pattern: string, category: string, more: object = {}): Promise<unknown> => h.call('set_category_rule', { match_type: 'merchant_contains', pattern, category, create_category: true, ...more });

describe('a misspelt category', () => {
  it('goes away when its rule is removed, with a top-level one made for it', async () => {
    const r = (await file('FAKE GRILL', 'Resturants', { parent: 'Food' })) as { rule_id: string };
    expect(await names()).toContain('Resturants');
    expect(await h.call('remove_category_rule', { rule_id: r.rule_id })).toMatchObject({ unused_categories_removed: ['Resturants'] });
    expect(await names()).not.toContain('Resturants');
  });

  it('goes away when the shop is filed again under the right one', async () => {
    await file('FAKE GRILL', 'Resturants', { parent: 'Food' });
    expect(await file('FAKE GRILL', 'Dining')).toMatchObject({ transactions_affected: 2, replaced_rule_for: ['Resturants'], unused_categories_removed: ['Resturants'] });
    expect((await tree()).user_rules).toMatchObject([{ pattern: 'FAKE GRILL', category: 'Dining' }]);
    expect(await names()).not.toContain('Resturants');
  });

  it('stays while something uses it, and a built-in one always stays', async () => {
    await file('FAKE GRILL', 'Outings');
    const sofa = (await file('FAKE SOFAS', 'Outings')) as { rule_id: string };
    expect(await h.call('remove_category_rule', { rule_id: sofa.rule_id })).not.toHaveProperty('unused_categories_removed');
    const gas = (await file('NO SUCH SHOP', 'Fuel')) as { rule_id: string };
    await h.call('remove_category_rule', { rule_id: gas.rule_id });
    expect(await names()).toEqual(expect.arrayContaining(['Outings', 'Fuel']));
  });
});

describe('recategorize with rename_category', () => {
  const rename = (from: string, to: string, dry_run = false): Promise<unknown> => h.call('recategorize', { dry_run, rename_category: { from, to } });

  it('renames a category with its rows and rules; a dry run changes nothing', async () => {
    await file('FAKE GRILL', 'Outings', { parent: 'Food' });
    expect(await rename('Outings', 'Evenings out', true)).toMatchObject({ dry_run: true, renamed_category: { transactions: 2, rules: 1, merged_into_existing: false } });
    expect(await names()).toContain('Outings');
    await rename('Outings', 'Evenings out');
    const t = await tree();
    expect(t.user_rules).toMatchObject([{ category: 'Evenings out' }]);
    expect(t.categories.find((c) => c.name === 'Food')?.children.find((c) => c.name === 'Evenings out')?.txn_count).toBe(2);
    expect(await names()).not.toContain('Outings');
    expect(await h.call('recategorize', {})).toMatchObject({ changed_count: 0 });
    // Only the case differs: still one category.
    await rename('Evenings out', 'Evenings Out');
    expect(await names()).not.toContain('Evenings out');
  });

  it('merges into an existing category and takes on whether it is a transfer', async () => {
    await file('E-TRANSFER', 'Family');
    expect(await rename('Family', 'Transfers')).toMatchObject({ renamed_category: { merged_into_existing: true, transactions: 1 }, changed_count: 1 });
    const q = (await h.call('query_transactions', { categories: ['Transfers'] })) as { transactions: { is_transfer?: boolean }[] };
    expect(q.transactions).toMatchObject([{ is_transfer: true }]);
  });

  it('refuses a built-in category, an unknown one, and a second spelling', async () => {
    await file('FAKE GRILL', 'Outings');
    expect(await h.callError('recategorize', { rename_category: { from: 'Dining', to: 'Eating' } })).toMatch(/built-in category/);
    expect(await h.callError('recategorize', { rename_category: { from: 'Nope', to: 'Eating' } })).toMatch(/does not exist/);
    expect(await h.callError('recategorize', { rename_category: { from: 'Outings', to: 'dining' } })).toMatch(/Dining already exists/);
    expect(await h.callError('recategorize', { rename_category: { from: 'Outings', to: 'Card 4111111111111111' } })).toMatch(/holds a long number/);
  });

  it('a renamed health sub-category stays hidden, in the dry run too', async () => {
    await file('FAKE GRILL', 'Clinic', { parent: 'Health' });
    for (const dry of [true, false]) expect(JSON.stringify(await rename('Clinic', 'Care', dry))).not.toMatch(/GRILL/i);
    expect(JSON.stringify(await h.call('query_transactions'))).not.toMatch(/GRILL/i);
  });
});

describe('answers stay small', () => {
  it('list_categories counts the rules and lists them only when asked', async () => {
    const before = JSON.stringify(await h.call('list_categories')).length;
    for (let i = 0; i < 20; i++) await file(`SHOP NUMBER ${String.fromCharCode(65 + i)}`, 'Shopping');
    const after = (await h.call('list_categories')) as { user_rules_count: number };
    expect(after.user_rules_count).toBe(20);
    expect(after).not.toHaveProperty('user_rules');
    expect(JSON.stringify(after).length).toBeLessThan(before + 5);
  });

  it('a transaction carries only the fields that apply to it', async () => {
    const rule = (await file('FAKE GRILL', 'Dining')) as { rule_id: string };
    const q = (await h.call('query_transactions')) as { transactions: Record<string, unknown>[] };
    expect(Object.keys(q.transactions.find((t) => t.raw_description === 'FAKE SOFAS') ?? {})).toEqual(['id', 'account_id', 'date', 'amount_cents', 'amount_display', 'raw_description', 'merchant', 'category']);
    expect(q.transactions.find((t) => t.raw_description === 'FAKE GRILL')).toMatchObject({ user_rule_id: rule.rule_id });
  });

  it('merchants are listed up to 75, the rest summed', async () => {
    // Letters first: at the end, a number is taken for a store number and "BC" for a province.
    const shop = (i: number): string => `${String.fromCharCode(65 + Math.floor(i / 26), 65 + (i % 26))} SHOP`;
    const rows = Array.from({ length: 90 }, (_, i) => `10/10/2026,${shop(i)},1.00,,${(1000 - i - 1).toFixed(2)}`);
    await h.call('ingest_statement', { path: h.putStatement('inbox/oct.csv', rows.join('\n') + '\n'), bank: 'TD', format: 'chequing_csv', account_id: 'other' });
    const s = (await h.call('get_spending_summary', { group_by: 'merchant', account_ids: ['other'] })) as { rows: unknown[]; other: { group_count: number }; grand_total_cents: number };
    expect(s.rows).toHaveLength(75);
    expect(s.other.group_count).toBe(15);
    expect(s.grand_total_cents).toBe(-9000);
  });
});
