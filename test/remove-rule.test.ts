/**
 * remove_category_rule undoes a rule: a pattern that files every row under
 * Transfers drops them all from spending; removing it brings them back.
 * Built-in rules stay, and list_categories lists the user's rules.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

type Summary = { grand_total_cents: number };
const range = { from: '2026-11-01', to: '2026-11-30', group_by: 'category' };

describe('remove_category_rule', () => {
  it('undoes a rule that moved every row out of spending', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', readFileSync('test/fixtures/td-chequing-csv/typical.csv')), bank: 'TD', format: 'chequing_csv' });
    const before = ((await h.call('get_spending_summary', range)) as Summary).grand_total_cents;
    expect(before).toBeLessThan(0);

    const bad = (await h.call('set_category_rule', { match_type: 'description_regex', pattern: '.', category: 'Transfers' })) as { rule_id: string; transactions_affected: number };
    expect(bad.transactions_affected).toBeGreaterThan(0);
    expect(((await h.call('get_spending_summary', range)) as Summary).grand_total_cents).toBe(0);

    const listed = (await h.call('list_categories', { include_rules: true })) as { user_rules: { rule_id: string; pattern: string | null }[] };
    expect(listed.user_rules).toEqual([expect.objectContaining({ rule_id: bad.rule_id, pattern: '.' })]);

    const r = (await h.call('remove_category_rule', { rule_id: bad.rule_id })) as { removed: boolean; transactions_affected: number };
    expect(r).toMatchObject({ removed: true });
    expect(r.transactions_affected).toBe(bad.transactions_affected);
    expect(((await h.call('get_spending_summary', range)) as Summary).grand_total_cents).toBe(before);
    expect(((await h.call('list_categories', { include_rules: true })) as { user_rules: unknown[] }).user_rules).toEqual([]);
  });

  it('hides the pattern of a rule for a sensitive category unless asked', async () => {
    const h = await createHarness();
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'SAMPLE DRUGSTORE', category: 'Pharmacy' });
    const quiet = (await h.call('list_categories', { include_rules: true })) as { user_rules: { pattern: string | null; pattern_redacted: boolean }[] };
    expect(quiet.user_rules).toEqual([expect.objectContaining({ pattern: null, pattern_redacted: true })]);
    const shown = (await h.call('list_categories', { include_rules: true, include_sensitive_detail: true })) as { user_rules: { pattern: string | null }[] };
    expect(shown.user_rules[0]?.pattern).toBe('SAMPLE DRUGSTORE');
  });

  it('refuses an unknown rule and a built-in one', async () => {
    const h = await createHarness();
    expect(await h.callError('remove_category_rule', { rule_id: 'r_nope' })).toBe('no rule r_nope; list_categories with include_rules lists the rules you added');
    const builtin = h.ctx.db.prepare('SELECT rule_id FROM category_rules WHERE is_user_defined = 0 LIMIT 1').pluck().get() as string;
    expect(await h.callError('remove_category_rule', { rule_id: builtin })).toMatch(/is a built-in default rule and cannot be removed/);
  });
});
