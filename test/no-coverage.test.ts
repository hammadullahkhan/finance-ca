/**
 * A range no stored statement covers: an empty result or a zero total there
 * is unknown, not zero, and the coverage warning says so first.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

type Warned = { coverage_warning: { codes: string[]; message: string } | null };

async function harness(): Promise<Awaited<ReturnType<typeof createHarness>>> {
  const h = await createHarness();
  // Covers 2026-10-xx to 2026-11-xx.
  await h.call('ingest_statement', { path: h.putStatement('td.csv', readFileSync('test/fixtures/td-chequing-csv/typical.csv', 'utf8')), bank: 'TD', format: 'chequing_csv' });
  return h;
}

describe('no_coverage', () => {
  it.each([
    ['query_transactions', {}],
    ['get_spending_summary', { group_by: 'category' }],
    ['get_cash_flow', {}],
    ['find_anomalies', {}],
  ])('%s over a year with no statement leads with no_coverage', async (name, extra) => {
    const h = await harness();
    const r = (await h.call(name, { ...extra, from: '2020-01-01', to: '2020-12-31' })) as Warned;
    expect(r.coverage_warning?.codes[0]).toBe('no_coverage');
    expect(r.coverage_warning?.message).toMatch(/^no stored statement covers any part of this range, so an empty result or a zero total here means unknown, not zero/);
  });

  it('a range the statement covers part of has no no_coverage', async () => {
    const h = await harness();
    const r = (await h.call('get_cash_flow', { from: '2026-11-01', to: '2027-03-31' })) as Warned;
    expect(r.coverage_warning?.codes ?? []).not.toContain('no_coverage');
  });

  it('an account filter counts only that account', async () => {
    const h = await harness();
    await h.call('ingest_statement', { path: h.putStatement('old.csv', '01/05/2025,OLD ROW,1.00,,99.00\n01/06/2025,OLD ROW 2,1.00,,98.00\n'), bank: 'TD', format: 'chequing_csv', account_id: 'td-old' });
    const r = (await h.call('get_cash_flow', { from: '2026-11-01', to: '2026-11-30', account_ids: ['td-old'] })) as Warned;
    expect(r.coverage_warning?.codes[0]).toBe('no_coverage');
    const both = (await h.call('get_cash_flow', { from: '2026-11-01', to: '2026-11-30', account_ids: ['td-old', 'td-chequing'] })) as Warned;
    expect(both.coverage_warning?.codes ?? []).not.toContain('no_coverage');
  });
});

describe('missing months in coverage_warning are runs', () => {
  it.each([
    [[], []],
    [['2026-01'], ['2026-01']],
    [['2026-01', '2026-02', '2026-03'], ['2026-01..2026-03']],
    [['2025-11', '2025-12', '2026-01', '2026-03'], ['2025-11..2026-01', '2026-03']],
    [['2026-01', '2026-03', '2026-05'], ['2026-01', '2026-03', '2026-05']],
  ])('%j → %j', async (months, runs) => {
    const { monthRuns } = await import('../src/server/tools/shared.js');
    expect(monthRuns(months)).toEqual(runs);
  });

  it('a 37-year range is one run per account, not 444 months', async () => {
    const h = await harness();
    const r = (await h.call('get_cash_flow', { from: '1990-01-01', to: '2026-12-31' })) as { coverage_warning: { missing_months: { months: string[] }[] } };
    const months = r.coverage_warning.missing_months[0]?.months ?? [];
    expect(months[0]).toMatch(/^1990-01\.\.\d{4}-\d{2}$/);
    expect(months.length).toBeLessThan(5);
  });
});
