/**
 * CLAUDE.md rule 10: a batch that does not reconcile is stored but flagged,
 * and coverage_warning appears in every dependent aggregate. Every tool that
 * reads transactions or stored balances is called over a range holding such a
 * batch and must name it; every other tool must be listed as exempt with a
 * reason, so a new tool cannot silently skip the warning.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

// TD chequing; the opening balance is derived from the first row (4000.00 − 3000.00 = 1000.00).
const LINES = [
  '01/02/2026,PAYROLL SAMPLE EMPLOYER,,3000.00,4000.00',
  '01/10/2026,TFSA CONTRIBUTION,500.00,,3500.00',
  '01/12/2026,RESP CONTRIBUTION,100.00,,3400.00',
  '01/15/2026,SAMPLE HYDRO UTILITY,100.00,,3300.00',
];
const FIXED = LINES.join('\n') + '\n';
// The last printed balance is 100.00 short of opening + Σ amounts, so the batch does not reconcile.
const BROKEN = FIXED.replace('100.00,,3300.00', '100.00,,3200.00');

/** Tool → arguments covering January 2026. */
const DEPENDENT: Record<string, Record<string, unknown>> = {
  query_transactions: { from: '2026-01-01', to: '2026-01-31' },
  export_transactions: { from: '2026-01-01', to: '2026-01-31' },
  get_spending_summary: { from: '2026-01-01', to: '2026-01-31', group_by: 'category' },
  get_cash_flow: { from: '2026-01-01', to: '2026-01-31' },
  get_recurring_charges: {},
  find_anomalies: { from: '2026-01-01', to: '2026-01-31' },
  get_bills: { from: '2026-01-01', to: '2026-01-31' },
  list_potential_deductions: { tax_year: 2026 },
  get_income_and_tax_summary: { tax_year: 2026 },
  get_registered_room: { account_type: 'tfsa', tax_year: 2026 },
  get_resp_status: { tax_year: 2026 },
  get_balance_history: { account_id: 'td-chequing' },
  get_net_worth: { as_of: '2026-01-31' },
};

const EXEMPT: Record<string, string> = {
  list_accounts: 'a directory of accounts; get_ingest_report and get_coverage_gaps carry the detail',
  get_coverage_gaps: 'is itself the coverage report',
  get_ingest_report: 'reports balance_reconciles per batch directly',
  list_pending_statements: 'lists files, reads no stored data',
  ingest_statement: 'returns balance_reconciles and a balance_does_not_reconcile warning',
  get_uncategorized: 'a work list for categorizing, not a total',
  list_categories: 'reads no transactions',
  set_category_rule: 'write tool; its preview is a list of matches, not a total',
  remove_category_rule: 'write tool; its preview is a list of matches, not a total',
  recategorize: 'write tool',
  upsert_account_facts: 'write tool',
  remove_stored_data: 'write tool; returns what it removes, not a total',
  record_income_slip: 'write tool',
  remove_income_slip: 'write tool',
  get_mortgage_summary: 'from user-stated mortgage facts, not statements',
  project_mortgage: 'from user-stated mortgage facts, not statements',
  estimate_tax: 'from figures the model passes in',
};

async function load(text: string): Promise<Harness> {
  const h = await createHarness();
  await h.call('set_category_rule', { match_type: 'description_regex', pattern: 'SAMPLE HYDRO', category: 'Utilities' });
  const r = (await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', text), bank: 'TD', format: 'chequing_csv' })) as { status: string; balance_reconciles: boolean };
  expect(r.status).toBe('ok');
  expect(r.balance_reconciles).toBe(text === FIXED);
  return h;
}

type Warn = { coverage_warning?: { codes: string[]; batches: { account_id: string }[] } | null };

describe('coverage_warning sweep (rule 10)', () => {
  it('every tool is either checked here or exempt with a reason', async () => {
    const h = await createHarness();
    const names = (await h.client.listTools()).tools.map((t) => t.name).sort();
    expect([...Object.keys(DEPENDENT), ...Object.keys(EXEMPT)].sort()).toEqual(names);
  });

  it('every dependent tool names a batch that did not reconcile', async () => {
    const h = await load(BROKEN);
    const missing: string[] = [];
    for (const [tool, args] of Object.entries(DEPENDENT)) {
      const w = ((await h.call(tool, args)) as Warn).coverage_warning;
      if (!w?.codes.includes('unreconciled_batches') || !w.batches.some((b) => b.account_id === 'td-chequing')) missing.push(tool);
    }
    expect(missing).toEqual([]);
  });

  it('a reconciling batch raises no unreconciled_batches warning anywhere', async () => {
    const h = await load(FIXED);
    const flagged: string[] = [];
    for (const [tool, args] of Object.entries(DEPENDENT)) {
      const w = ((await h.call(tool, args)) as Warn).coverage_warning;
      if (w === undefined) flagged.push(`${tool}: no coverage_warning field`);
      else if (w?.codes.includes('unreconciled_batches')) flagged.push(tool);
    }
    expect(flagged).toEqual([]);
  });

  it('the data really reaches each tool (the warning is not on an empty answer)', async () => {
    const h = await load(BROKEN);
    const room = (await h.call('get_registered_room', DEPENDENT['get_registered_room'])) as { contributions_ytd_cents: number };
    expect(room.contributions_ytd_cents).toBe(50000);
    const bills = (await h.call('get_bills', DEPENDENT['get_bills'])) as { bills: unknown[] };
    expect(bills.bills).toHaveLength(1);
    const nw = (await h.call('get_net_worth', DEPENDENT['get_net_worth'])) as { total_cents: number };
    expect(nw.total_cents).toBe(320000);
  });
});
