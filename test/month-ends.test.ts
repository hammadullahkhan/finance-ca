import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { monthEndBalances } from '../src/ingest/month-ends.js';
import { createHarness } from './helpers/harness.js';

// Synthetic rows run to the end of December 2026; ingest refuses rows dated after its today.
const AFTER_FIXTURES = (): string => '2027-01-15T00:00:00.000Z';

describe('monthEndBalances', () => {
  const rows = [
    { txnDate: '2026-10-15', amountCents: -1000 },
    { txnDate: '2026-11-30', amountCents: 500 },
    { txnDate: '2026-12-01', amountCents: -200 },
    { txnDate: '2026-12-20', amountCents: -300 },
  ];

  it('closing minus everything dated after each month end; skips the last day and anything before the period', () => {
    // Oct 31: 10000 - (500 - 200 - 300) = 10000; Nov 30: 10000 - (-200 - 300) = 10500.
    expect(monthEndBalances({ from: '2026-10-10', to: '2026-12-20' }, 10000, rows)).toEqual([
      { date: '2026-10-31', balanceCents: 10000 },
      { date: '2026-11-30', balanceCents: 10500 },
    ]);
  });

  it('a period ending on a month end has no extra point for it, and row order does not matter', () => {
    expect(monthEndBalances({ from: '2026-10-01', to: '2026-11-30' }, 10000, [...rows].reverse().slice(2))).toEqual([{ date: '2026-10-31', balanceCents: 9500 }]);
    expect(monthEndBalances({ from: '2026-11-01', to: '2026-11-30' }, 10000, [])).toEqual([]);
  });

  it('handles February and year ends', () => {
    expect(monthEndBalances({ from: '2027-12-15', to: '2028-03-02' }, 0, []).map((m) => m.date)).toEqual(['2027-12-31', '2028-01-31', '2028-02-29']);
  });
});

describe('get_balance_history with month ends', () => {
  it('a reconciling two-month TD export gives the derived month end and the closing balance; replacing the batch removes both', async () => {
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    const fixture = readFileSync(join(import.meta.dirname, 'fixtures', 'td-chequing-csv', 'edge-year-rollover-newest-first.csv'));
    const r = (await h.call('ingest_statement', { path: h.putStatement('td.csv', fixture), bank: 'TD', format: 'chequing_csv' })) as {
      status: string;
      account_id: string;
      batch_id: string;
      balance_reconciles: boolean;
      period: { from: string; to: string };
    };
    expect(r).toMatchObject({ status: 'ok', balance_reconciles: true });
    const hist = (await h.call('get_balance_history', { account_id: r.account_id })) as { balances: { date: string; balance_cents: number; source: string }[] };
    // The file's own running balance after its last 2026 row is 956.79.
    expect(hist.balances.filter((b) => b.source === 'statement_month_end')).toEqual([expect.objectContaining({ date: '2026-12-31', balance_cents: 95679 })]);
    expect(hist.balances.at(-1)).toMatchObject({ date: r.period.to, source: 'statement' });
    const net = (await h.call('get_net_worth', { as_of: '2026-12-31' })) as { total_cents: number };
    expect(net.total_cents).toBe(95679);
    await h.call('ingest_statement', { path: h.putStatement('td-again.csv', Buffer.concat([fixture, Buffer.from('\n')])), bank: 'TD', format: 'chequing_csv', replace_batch_id: r.batch_id });
    const after = (await h.call('get_balance_history', { account_id: r.account_id })) as { balances: { date: string; source: string }[] };
    expect(after.balances.map((b) => [b.date, b.source])).toEqual(hist.balances.map((b) => [b.date, b.source]));
  });
});
