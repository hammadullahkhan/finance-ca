/**
 * Tools computed separately must not contradict each other: the model is
 * entitled to combine their numbers. Over a multi-bank data set with
 * transfers and a sensitive category, for every account filter and with and
 * without transfers: spending totals equal cash-flow totals, every group_by
 * gives the same grand total, the individual rows sum to it, and month,
 * quarter and year cash flow agree. The export_transactions file holds the same
 * rows, and its dollar amounts add up to the same net.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCents } from '../src/money.js';
import { createHarness } from './helpers/harness.js';

/** The fields of one CSV line, quotes undone. */
function fields(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? '';
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

const F = join(import.meta.dirname, 'fixtures');
const FILES = [
  'td-chequing-csv/typical.csv',
  'td-credit-card-csv/typical.csv',
  'bank-csv/rbc/chequing.csv',
  'bank-csv/rbc/visa.csv',
  'bank-csv/cibc/chequing.csv',
  'bank-csv/cibc/visa.csv',
  'bank-csv/bmo/chequing.csv',
  'bank-csv/bmo/mastercard.csv',
  'bank-csv/scotiabank/chequing.csv',
  'bank-csv/scotiabank/card.csv',
  'bank-csv/tangerine/chequing.csv',
];
const PHARMACY = '11/05/2026,REXALL #1234 TORONTO ON,42.50,,957.50\n11/20/2026,REXALL #1234 TORONTO ON,,10.00,967.50\n';

type Sum = { grand_total_cents: number };
type Cash = { total: { inflow_cents: number; refunds_cents: number; outflow_cents: number; net_cents: number }; periods: { period: string; inflow_cents: number; refunds_cents: number; outflow_cents: number }[] };
type Txns = { transactions: { amount_cents: number }[]; truncated: boolean };

describe('cross-tool consistency', () => {
  it('spending, cash flow and individual rows agree for every account and transfer setting', async () => {
    const h = await createHarness();
    for (const rel of FILES) {
      const name = rel.replace(/\//g, '-').replace('bank-csv-', '');
      // The synthetic bank fixtures repeat each other's rows; here they stand for distinct accounts.
      const r = (await h.call('ingest_statement', { path: h.putStatement(name, readFileSync(join(F, rel))), allow_matching_account: true })) as { status: string };
      expect(r.status, rel).toBe('ok');
    }
    // A second TD chequing account holding a pharmacy charge and refund (sensitive category).
    await h.call('upsert_account_facts', { account_id: 'td-chequing-health', create_account: { institution: 'TD', kind: 'chequing', mask: '0009' }, facts: {} });
    const ph = (await h.call('ingest_statement', { path: h.putStatement('td-chequing-2.csv', PHARMACY), bank: 'TD', format: 'chequing_csv', account_id: 'td-chequing-health' })) as { status: string };
    expect(ph.status).toBe('ok');
    const accounts = ((await h.call('list_accounts')) as { accounts: { account_id: string }[] }).accounts.map((a) => a.account_id);
    expect(accounts.length).toBeGreaterThanOrEqual(12);

    const range = { from: '2026-01-01', to: '2026-12-31' };
    const problems: string[] = [];
    const eq = <T,>(label: string, a: T, b: T): void => {
      if (a !== b) problems.push(`${label}: ${a} vs ${b}`);
    };
    for (const include_transfers of [false, true]) {
      for (const ids of [undefined, ...accounts.map((x) => [x])]) {
        const f = { ...range, include_transfers, ...(ids ? { account_ids: ids } : {}) };
        const tag = `${ids?.[0] ?? 'all'} transfers=${include_transfers}`;
        const cash = (await h.call('get_cash_flow', { ...f, granularity: 'month' })) as Cash;
        const spend = async (direction: string, group_by: string): Promise<number> =>
          ((await h.call('get_spending_summary', { ...f, direction, group_by })) as Sum).grand_total_cents;
        for (const g of ['month', 'quarter', 'year', 'category', 'merchant', 'account', 'month_category', 'year_category']) {
          eq(`${tag} out/${g} vs cash outflow`, await spend('out', g), cash.total.outflow_cents);
          eq(`${tag} in/${g} vs cash inflow + refunds`, await spend('in', g), cash.total.inflow_cents + cash.total.refunds_cents);
          eq(`${tag} both/${g} vs cash net`, await spend('both', g), cash.total.net_cents);
        }
        const rows = (await h.call('query_transactions', { ...f, direction: 'both', limit: 1000 })) as Txns;
        expect(rows.truncated).toBe(false);
        eq(`${tag} rows vs cash net`, rows.transactions.reduce((s, t) => s + t.amount_cents, 0), cash.total.net_cents);
        const exported = (await h.call('export_transactions', { ...f, direction: 'both' })) as { file: string | null; rows: number };
        eq(`${tag} export rows vs query rows`, exported.rows, rows.transactions.length);
        if (exported.file !== null) {
          const name = exported.file.split(/[\\/]/).pop() ?? '';
          const lines = readFileSync(join(h.ctx.config.home, 'exports', name), 'utf8').slice(1).trimEnd().split('\r\n').slice(1);
          eq(`${tag} export lines`, lines.length, exported.rows);
          eq(`${tag} export amounts vs cash net`, lines.reduce((s, l) => s + parseCents(fields(l)[3] ?? ''), 0), cash.total.net_cents);
        }
        for (const granularity of ['month', 'quarter', 'year']) {
          const c = (await h.call('get_cash_flow', { ...f, granularity })) as Cash;
          const s = (await h.call('get_spending_summary', { ...f, direction: 'out', group_by: granularity, limit: 2000 })) as { rows: Record<string, string | number>[] };
          const byPeriod = Object.fromEntries(s.rows.map((r) => [String(r[granularity]), r['total_cents']]));
          eq(`${tag} ${granularity} spending per period vs cash outflow`, JSON.stringify(byPeriod), JSON.stringify(Object.fromEntries(c.periods.filter((p) => p.outflow_cents !== 0).map((p) => [p.period, p.outflow_cents]))));
          eq(`${tag} ${granularity} inflow`, c.total.inflow_cents, cash.total.inflow_cents);
          eq(`${tag} ${granularity} outflow`, c.total.outflow_cents, cash.total.outflow_cents);
        }
        eq(`${tag} month periods sum`, cash.periods.reduce((s, p) => s + p.inflow_cents + p.refunds_cents + p.outflow_cents, 0), cash.total.net_cents);
      }
    }
    expect(problems).toEqual([]);
  }, 60_000);
});
