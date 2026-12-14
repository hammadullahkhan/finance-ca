/**
 * Answers built from no stored data at all carry coverage_warning
 * no_coverage, so an empty list or a $0.00 total reads as unknown, not zero.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

type W = { coverage_warning: { codes: string[] } | null };

describe('answers over no stored data', () => {
  it('get_net_worth with no account says the zero total is unknown', async () => {
    const h = await createHarness();
    const r = (await h.call('get_net_worth')) as W & { total_cents: number };
    expect(r.total_cents).toBe(0);
    expect(r.coverage_warning?.codes).toEqual(['no_coverage']);
  });

  it('get_net_worth with only a stale balance says so too', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'Other', kind: 'tfsa' }, facts: { balance_cents: 100000 }, as_of_date: '2025-01-01' });
    const r = (await h.call('get_net_worth')) as W & { excluded_accounts: unknown[] };
    expect(r.excluded_accounts).toHaveLength(1);
    expect(r.coverage_warning?.codes).toEqual(['no_coverage', 'balances_left_out']);
  });

  it('get_net_worth with a recent balance has no such warning', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'Other', kind: 'tfsa' }, facts: { balance_cents: 100000 } });
    expect(((await h.call('get_net_worth')) as W).coverage_warning).toBeNull();
  });

  it('get_recurring_charges with no transactions says the empty list is unknown', async () => {
    const h = await createHarness();
    const r = (await h.call('get_recurring_charges')) as W & { recurring: unknown[] };
    expect(r.recurring).toEqual([]);
    expect(r.coverage_warning?.codes).toEqual(['no_coverage']);
  });
});
