/**
 * Creating a category through set_category_rule: a name equal to an existing
 * one but for case or spacing is refused (it would split one kind of spending
 * across two names); a merely similar name is created and the answer names
 * the similar ones.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const rule = (category: string) => ({ match_type: 'merchant_exact', pattern: `SHOP ${category}`, category, create_category: true });

describe('creating categories', () => {
  it.each([
    ['groceries', 'category Groceries already exists; use that name (names are matched exactly)'],
    ['GROCERIES', 'category Groceries already exists; use that name (names are matched exactly)'],
    ['Groceries ', 'category name "Groceries " has stray spaces'],
    ['Home  Office', 'category name "Home  Office" has stray spaces'],
  ])('refuses %j', async (name, message) => {
    const h = await createHarness();
    expect(await h.callError('set_category_rule', rule(name))).toBe(message);
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM categories WHERE name = ?').pluck().get(name)).toBe(0);
  });

  it('creates a similar name and says which existing ones it resembles', async () => {
    const h = await createHarness();
    const r = (await h.call('set_category_rule', rule('Grocery'))) as { similar_existing_categories?: string[] };
    expect(r.similar_existing_categories).toEqual(['Groceries']);
  });

  it('says nothing for a name unlike any other', async () => {
    const h = await createHarness();
    const r = (await h.call('set_category_rule', rule('Boat'))) as Record<string, unknown>;
    expect(r).not.toHaveProperty('similar_existing_categories');
  });
});
