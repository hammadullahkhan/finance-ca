/**
 * A reversed range or an unknown account id returned empty results, which
 * read exactly like "no spending": a wrong answer, not an error. Every read
 * tool now refuses both before its handler runs (register.ts checkCommonArgs).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../src/server/tools/index.js';
import { createHarness } from './helpers/harness.js';

const takes = (param: string): string[] => ALL_TOOLS.filter((t) => !t.writes && param in t.inputSchema).map((t) => t.name);

/** Required arguments other than the ones under test, per tool. */
const REQUIRED: Record<string, Record<string, unknown>> = {
  get_spending_summary: { group_by: 'month' },
  get_balance_history: { account_id: 'td-chequing' },
};

async function harnessWithData(): Promise<Awaited<ReturnType<typeof createHarness>>> {
  const h = await createHarness();
  await h.call('ingest_statement', { path: h.putStatement('td.csv', readFileSync('test/fixtures/td-chequing-csv/typical.csv', 'utf8')), bank: 'TD', format: 'chequing_csv' });
  return h;
}

describe('a reversed range is refused by every read tool that takes one', () => {
  const tools = takes('from').filter((n) => takes('to').includes(n));
  it('covers the range tools', () => {
    expect(tools).toEqual(expect.arrayContaining(['query_transactions', 'get_cash_flow', 'get_coverage_gaps', 'find_anomalies']));
  });
  it.each(tools)('%s', async (name) => {
    const h = await harnessWithData();
    const err = await h.callError(name, { ...REQUIRED[name], from: '2026-12-31', to: '2026-01-01' });
    expect(err).toMatch(/from \(2026-12-31\) is after to \(2026-01-01\)/);
  });
});

describe('an unknown account id is refused by every read tool that takes one', () => {
  const many = takes('account_ids');
  const one = takes('account_id');
  it('covers the account tools', () => {
    expect(many).toEqual(expect.arrayContaining(['query_transactions', 'get_spending_summary']));
    expect(one.length).toBeGreaterThan(0);
  });
  it.each(many)('%s (account_ids)', async (name) => {
    const h = await harnessWithData();
    expect(await h.callError(name, { ...REQUIRED[name], account_ids: ['td-chequing', 'nope'] })).toMatch(/^unknown account_id "nope"; stored accounts: td-chequing \(list_accounts\)/);
  });
  it.each(one)('%s (account_id)', async (name) => {
    const h = await harnessWithData();
    expect(await h.callError(name, { ...REQUIRED[name], account_id: 'nope' })).toMatch(/^unknown account_id "nope"/);
  });
  it('a known id still works', async () => {
    const h = await harnessWithData();
    expect(await h.call('query_transactions', { account_ids: ['td-chequing'] })).toMatchObject({ truncated: false });
  });
});

describe('an unknown category name is refused by every read tool that takes categories', () => {
  const tools = takes('categories');
  it('covers the category tools', () => {
    expect(tools).toEqual(expect.arrayContaining(['query_transactions', 'get_spending_summary']));
  });
  it.each(tools)('%s', async (name) => {
    const h = await harnessWithData();
    expect(await h.callError(name, { ...REQUIRED[name], categories: ['Groceries', 'grocery'] })).toMatch(/^unknown category "grocery" \(did you mean "Groceries"\?\); list_categories/);
  });
  it('a known name, parent or leaf, still works', async () => {
    const h = await harnessWithData();
    expect(await h.call('get_spending_summary', { group_by: 'month', categories: ['Health', 'Groceries'] })).toMatchObject({ group_by: 'month' });
  });
});


describe('an argument a tool does not take is refused, not silently dropped', () => {
  it('get_uncategorized with a range it does not support', async () => {
    const h = await harnessWithData();
    expect(await h.callError('get_uncategorized', { from: '2026-11-01', to: '2026-11-30' })).toMatch(/unrecognized key/i);
  });

  it('every listed input schema says no other properties', async () => {
    const h = await harnessWithData();
    const { tools } = await h.client.listTools();
    expect(tools.length).toBe(ALL_TOOLS.length);
    for (const t of tools) expect([t.name, t.inputSchema.additionalProperties]).toEqual([t.name, false]);
  });
});
