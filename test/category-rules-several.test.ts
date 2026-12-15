/**
 * After a first load, get_uncategorized lists dozens of merchants, and filing
 * each was its own set_category_rule call, each re-filing every stored row.
 * `rules` takes up to 50: all are checked before any is stored, so one refused
 * rule stores none; they are stored together and applied once.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const CSV =
  '11/01/2026,ACME WIDGETS 001,10.00,,990.00\n' +
  '11/02/2026,ZEPHYR KITES,20.00,,970.00\n' +
  '11/03/2026,ZEPHYR KITES,5.00,,965.00\n' +
  '11/04/2026,QUILLFEATHER CO,30.00,,935.00\n';

type Rules = {
  rules: { rule_id: string; pattern: string; category: string; transactions_filed?: number; replaced_rule_for?: string[]; rule_never_matched?: unknown }[];
  applied: boolean;
  transactions_affected: number;
  transactions_that_would_change: number;
  preview: unknown[];
};

async function harness(): Promise<Awaited<ReturnType<typeof createHarness>>> {
  const h = await createHarness();
  await h.call('ingest_statement', { path: h.putStatement('td.csv', CSV), bank: 'TD', format: 'chequing_csv' });
  return h;
}

const categories = async (h: Awaited<ReturnType<typeof createHarness>>): Promise<Record<string, string | null>> => {
  const r = (await h.call('query_transactions', {})) as { transactions: { raw_description: string; category: string | null }[] };
  return Object.fromEntries(r.transactions.map((t) => [t.raw_description, t.category]));
};

describe('set_category_rule rules', () => {
  it('files several merchants in one call, the same as one call each', async () => {
    const h = await harness();
    const r = (await h.call('set_category_rule', {
      rules: [
        { match_type: 'merchant_contains', pattern: 'ACME', category: 'Hobbies', create_category: true },
        { match_type: 'merchant_contains', pattern: 'ZEPHYR', category: 'Hobbies' }, // created by the rule before it
        { match_type: 'merchant_contains', pattern: 'QUILL', category: 'Gifts' },
      ],
    })) as Rules;
    expect(r.rules.map((x) => [x.category, x.transactions_filed])).toEqual([['Hobbies', 1], ['Hobbies', 2], ['Gifts', 1]]);
    expect(r).toMatchObject({ applied: true, transactions_affected: 4 });

    const one = await harness();
    await one.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'ACME', category: 'Hobbies', create_category: true });
    await one.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'ZEPHYR', category: 'Hobbies' });
    await one.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'QUILL', category: 'Gifts' });
    expect(await categories(h)).toEqual(await categories(one));
    expect(await h.call('get_spending_summary', { group_by: 'category' })).toEqual(await one.call('get_spending_summary', { group_by: 'category' }));
  });

  it('one refused rule stores none of them, and names which', async () => {
    const h = await harness();
    const before = await categories(h);
    const err = await h.callError('set_category_rule', {
      rules: [
        { match_type: 'merchant_contains', pattern: 'ACME', category: 'Hobbies', create_category: true },
        { match_type: 'merchant_contains', pattern: 'ZEPHYR', category: 'No Such Category' },
      ],
    });
    expect(err).toMatch(/^rules\[1\] \(merchant_contains "ZEPHYR"\): category No Such Category does not exist[^]*\. Nothing was stored\.$/);
    expect(err.match(/Nothing was stored/g)).toHaveLength(1);
    expect(await categories(h)).toEqual(before);
    const cats = (await h.call('list_categories')) as { categories: { name: string }[] };
    expect(JSON.stringify(cats)).not.toContain('Hobbies');
  });

  it('refuses the same pattern twice, and mixing one-rule fields with rules', async () => {
    const h = await harness();
    expect(
      await h.callError('set_category_rule', {
        rules: [
          { match_type: 'merchant_contains', pattern: 'ACME', category: 'Gifts' },
          { match_type: 'merchant_contains', pattern: 'ACME', category: 'Dining' },
        ],
      }),
    ).toMatch(/rules\[0\] and rules\[1\] have the same match_type and pattern/);
    expect(await h.callError('set_category_rule', { rules: [{ match_type: 'merchant_contains', pattern: 'ACME', category: 'Gifts' }], category: 'Gifts' })).toMatch(/not both/);
    expect(await h.callError('set_category_rule', { rules: [{ match_type: 'merchant_contains', pattern: 'ACME', category: 'Gifts' }], create_category: true })).toMatch(/inside each rule/);
    expect(await h.callError('set_category_rule', { match_type: 'merchant_contains', pattern: 'ACME' })).toMatch(/pass match_type, pattern and category/);
    expect(await h.callError('set_category_rule', { rules: Array.from({ length: 51 }, (_, i) => ({ match_type: 'merchant_exact', pattern: `X${String(i)}`, category: 'Gifts' })) })).toBeTruthy();
  });

  it('says which rule matched nothing, and previews without applying', async () => {
    const h = await harness();
    const r = (await h.call('set_category_rule', {
      rules: [
        { match_type: 'merchant_contains', pattern: 'QUILL', category: 'Gifts' },
        { match_type: 'merchant_exact', pattern: 'Zephyr Kite', category: 'Gifts' },
      ],
    })) as Rules;
    expect(r.rules[0]?.transactions_filed).toBe(1);
    expect(r.rules[1]?.transactions_filed).toBe(0);
    expect(Object.keys(r.rules[1] ?? {}).some((k) => !['rule_id', 'match_type', 'pattern', 'category', 'transactions_filed'].includes(k))).toBe(true);

    const dry = await harness();
    const d = (await dry.call('set_category_rule', { rules: [{ match_type: 'merchant_contains', pattern: 'ZEPHYR', category: 'Gifts' }], apply_to_existing: false })) as Rules;
    expect(d).toMatchObject({ applied: false, transactions_affected: 0, transactions_that_would_change: 2 });
    expect(d.rules[0]).not.toHaveProperty('transactions_filed');
  });

  it('a rule for a pattern already filed elsewhere replaces it', async () => {
    const h = await harness();
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'QUILL', category: 'Dining' });
    const r = (await h.call('set_category_rule', { rules: [{ match_type: 'merchant_contains', pattern: 'QUILL', category: 'Gifts' }] })) as Rules;
    expect(r.rules[0]?.replaced_rule_for).toEqual(['Dining']);
    expect((await categories(h))['QUILLFEATHER CO']).toBe('Gifts');
  });
});
