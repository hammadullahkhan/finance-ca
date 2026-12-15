/**
 * In a new data folder every answer is empty. "unknown, not zero" was already
 * said, but not why or what to do: an empty account list reads as "you have no
 * accounts". Until the first statement is ingested, list_accounts and the
 * no_coverage warning say so and point at list_pending_statements.
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

type Warned = { coverage_warning: { codes: string[]; message: string } | null };

describe('a data folder with nothing ingested yet', () => {
  it('says nothing is stored and what to call next', async () => {
    const h = await createHarness();
    expect(await h.call('list_accounts')).toEqual({ accounts: [], nothing_stored: expect.stringMatching(/^no statement has been ingested yet; list_pending_statements .*inbox_folder/) });
    for (const [tool, args] of [['get_spending_summary', { group_by: 'category' }], ['query_transactions', {}], ['get_cash_flow', {}], ['get_net_worth', {}], ['get_recurring_charges', {}]] as const) {
      const w = ((await h.call(tool, args)) as Warned).coverage_warning;
      expect(w?.codes, tool).toEqual(['no_coverage']);
      expect(w?.message, tool).toMatch(/^no statement has been ingested yet, so an empty result or a zero total here means unknown, not zero; list_pending_statements/);
    }
  });

  it('an account entered by hand is not a statement', async () => {
    const h = await createHarness();
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'Other', kind: 'tfsa' }, facts: { balance_cents: 100000 } });
    const r = (await h.call('list_accounts')) as { accounts: unknown[]; nothing_stored?: string };
    expect(r.accounts).toHaveLength(1);
    expect(r.nothing_stored).toMatch(/no statement has been ingested yet/);
  });

  it('goes away with the first statement; a range outside it keeps the usual message', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td.csv', '11/03/2026,FAKE GROCER,40.00,,960.00\n'), bank: 'TD', format: 'chequing_csv' });
    expect((await h.call('list_accounts')) as object).not.toHaveProperty('nothing_stored');
    const w = ((await h.call('get_spending_summary', { group_by: 'month', from: '2025-01-01', to: '2025-01-31' })) as Warned).coverage_warning;
    expect(w?.message).toMatch(/^no stored statement covers any part of this range/);
  });
});
