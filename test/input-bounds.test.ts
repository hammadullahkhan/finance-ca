/**
 * Model-supplied ids, names and text are bounded at the schema, so an
 * oversized request gets a plain validation error instead of failing inside
 * SQLite or being stored for good.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness } from './helpers/harness.js';

describe('input bounds', () => {
  afterEach(() => vi.restoreAllMocks());

  it('an oversized id list is refused before it reaches SQLite', async () => {
    const internal = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const h = await createHarness();
    const many = Array.from({ length: 40000 }, (_, i) => `acct-${i}`);
    expect(await h.callError('query_transactions', { account_ids: many })).toMatch(/too big|at most/i);
    expect(await h.callError('get_spending_summary', { group_by: 'month', categories: many })).toMatch(/too big|at most/i);
    expect(internal).not.toHaveBeenCalled();
    // The limit is far above real use: 200 ids pass it, and are then refused only as unknown accounts.
    expect(await h.callError('query_transactions', { account_ids: many.slice(0, 200) })).toMatch(/^unknown account_id "acct-0", .*and 195 more; stored accounts: none/);
  });

  it('a huge category name is refused, not stored', async () => {
    const h = await createHarness();
    const before = JSON.stringify(await h.call('list_categories', {})).length;
    expect(
      await h.callError('set_category_rule', { match_type: 'merchant_contains', pattern: 'X', category: 'C'.repeat(1_000_000), create_category: true }),
    ).toMatch(/too big|at most/i);
    expect(JSON.stringify(await h.call('list_categories', {})).length).toBe(before);
  });

  it('string facts are bounded', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'mtg', create_account: { institution: 'TD', kind: 'mortgage' }, facts: {} });
    expect(await h.callError('upsert_account_facts', { account_id: 'mtg', facts: { lender: 'L'.repeat(101) } })).toMatch(/at most 100 characters/);
  });
});
