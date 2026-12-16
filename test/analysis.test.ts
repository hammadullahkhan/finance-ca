import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectRecurring, type RecurringTxn } from '../src/analysis/recurring.js';
import { addDays, addMonths } from '../src/ingest/dates.js';
import { createHarness, type Harness } from './helpers/harness.js';

const FIX = join(import.meta.dirname, 'fixtures');
const chequing = readFileSync(join(FIX, 'td-chequing-csv', 'typical.csv'), 'utf8');

let seq = 0;
const txn = (date: string, cents: number, desc: string, extra: Partial<RecurringTxn> = {}): RecurringTxn => ({
  id: `t${String(++seq).padStart(5, '0')}`,
  account_id: 'a1',
  txn_date: date,
  amount_cents: cents,
  raw_description: desc,
  merchant: null,
  category: null,
  ...extra,
});
const monthly = (start: string, n: number, cents: (i: number) => number, desc: string, extra: Partial<RecurringTxn> = {}): RecurringTxn[] =>
  Array.from({ length: n }, (_, i) => txn(addMonths(start, i), cents(i), desc, extra));
const detect = (rows: RecurringTxn[], end = '2026-11-30'): ReturnType<typeof detectRecurring> =>
  detectRecurring(rows, { minOccurrences: 3, dataEnd: new Map([['a1', end]]) });

describe('detectRecurring', () => {
  it('finds a monthly subscription and its price change', () => {
    const rows = monthly('2025-12-03', 12, (i) => (i < 6 ? -1899 : -2099), 'NETFLIX.COM', { merchant: 'Netflix', category: 'Subscriptions' });
    const [s, ...rest] = detect(rows);
    expect(rest).toEqual([]);
    expect(s).toMatchObject({
      merchant: 'Netflix',
      category: 'Subscriptions',
      cadence: 'monthly',
      occurrences: 12,
      typical_amount_cents: -2099,
      first_seen: '2025-12-03',
      last_seen: '2026-11-03',
      amount_changes: [{ date: '2026-06-03', from_cents: -1899, to_cents: -2099 }],
      appears_active: true,
      annualized_cost_cents: -25188,
    });
  });

  it('picks the regular charge out of irregular spending at the same merchant', () => {
    const rows = [
      ...monthly('2026-01-15', 10, () => -1500, 'SAMPLE STORE'),
      txn('2026-02-02', -4312, 'SAMPLE STORE'),
      txn('2026-02-20', -899, 'SAMPLE STORE'),
      txn('2026-05-09', -12050, 'SAMPLE STORE'),
      txn('2026-07-30', -2275, 'SAMPLE STORE'),
    ];
    const found = detect(rows);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ merchant: 'SAMPLE STORE', typical_amount_cents: -1500, occurrences: 10 });
  });

  it('does not call irregular spending recurring', () => {
    const rows = [5, 19, 22, 60, 61, 140, 200].map((d, i) => txn(addDays('2026-01-01', d), -(1000 + i * 1300), 'SAMPLE CAFE'));
    expect(detect(rows)).toEqual([]);
  });

  it('tolerates one missed month', () => {
    const rows = monthly('2026-01-10', 11, () => -5000, 'SAMPLE GYM').filter((_, i) => i !== 4);
    expect(detect(rows)[0]).toMatchObject({ cadence: 'monthly', occurrences: 10 });
  });

  it('marks a charge that stopped as not active, judged from the data end, not the clock', () => {
    const rows = monthly('2026-01-10', 6, () => -5000, 'SAMPLE GYM');
    expect(detect(rows, '2026-11-30')[0]).toMatchObject({ appears_active: false, last_seen: '2026-06-10', days_since_last_seen: 173 });
    expect(detect(rows, '2026-07-01')[0]).toMatchObject({ appears_active: true });
  });

  it('classifies weekly, biweekly and quarterly cadences', () => {
    const every = (days: number, n: number, desc: string): RecurringTxn[] => Array.from({ length: n }, (_, i) => txn(addDays('2026-01-02', i * days), -2500, desc));
    const found = detect([...every(7, 8, 'WEEKLY THING'), ...every(14, 6, 'BIWEEKLY THING'), ...every(91, 4, 'QUARTERLY THING')]);
    expect(Object.fromEntries(found.map((s) => [s.merchant, s.cadence]))).toEqual({
      'WEEKLY THING': 'weekly',
      'BIWEEKLY THING': 'biweekly',
      'QUARTERLY THING': 'quarterly',
    });
    expect(found.find((s) => s.cadence === 'weekly')?.annualized_cost_cents).toBe(-2500 * 52);
  });

  it('ignores money in and needs min_occurrences', () => {
    expect(detect(monthly('2026-01-01', 6, () => 250000, 'PAYROLL'))).toEqual([]);
    expect(detect(monthly('2026-01-01', 2, () => -999, 'SAMPLE APP'))).toEqual([]);
  });
});

/** Seeds transactions directly, one batch per account spanning its rows' months. */
function seed(h: Harness, rows: { account?: string; date: string; cents: number; desc: string; category?: string; merchant?: string }[]): void {
  const db = h.ctx.db;
  const accounts = [...new Set(rows.map((r) => r.account ?? 'a1'))];
  for (const a of accounts) {
    const mine = rows.filter((r) => (r.account ?? 'a1') === a).map((r) => r.date).sort();
    const first = mine[0] ?? '';
    const last = mine[mine.length - 1] ?? '';
    db.prepare(`INSERT OR IGNORE INTO accounts (account_id, institution, kind, created_at) VALUES (?, 'TD', 'chequing', 'x')`).run(a);
    db.prepare(
      `INSERT INTO ingest_batches (batch_id, account_id, source_path, source_sha256, parser_id, parser_version, period_from, period_to,
         period_source, balance_reconciles, rows_parsed, rows_inserted, rows_failed, ingested_at)
       VALUES (?, ?, 'x', ?, 'p', 1, ?, ?, 'derived_from_rows', 1, 0, 0, 0, 'x')`,
    ).run(`b_${a}`, a, `sha_${a}`, `${first.slice(0, 7)}-01`, last);
  }
  const ins = db.prepare(
    `INSERT INTO transactions (id, account_id, batch_id, txn_date, amount_cents, raw_description, merchant, category, natural_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  rows.forEach((r, i) => {
    const a = r.account ?? 'a1';
    const id = `s${String(i).padStart(5, '0')}`;
    ins.run(id, a, `b_${a}`, r.date, r.cents, r.desc, r.merchant ?? null, r.category ?? null, id);
  });
}

describe('get_recurring_charges', () => {
  it('reports series with display amounts and redacts sensitive merchants', async () => {
    const h = await createHarness();
    seed(h, [
      ...Array.from({ length: 6 }, (_, i) => ({ date: addMonths('2026-06-05', i), cents: -1599, desc: 'SAMPLE STREAMING', merchant: 'Sample Streaming', category: 'Subscriptions' })),
      ...Array.from({ length: 6 }, (_, i) => ({ date: addMonths('2026-06-12', i), cents: -4250, desc: 'SAMPLE PHARMACY #9', merchant: 'Sample Pharmacy', category: 'Pharmacy' })),
    ]);
    const r = (await h.call('get_recurring_charges')) as { recurring: Record<string, unknown>[]; window: { to: string } };
    expect(r.window.to).toBe('2026-11-12');
    expect(r.recurring).toEqual([
      expect.objectContaining({ merchant: null, category: 'Health', redacted: true, annualized_cost_cents: -51000, cadence: 'monthly' }),
      expect.objectContaining({ merchant: 'Sample Streaming', category: 'Subscriptions', annualized_cost_display: '-$191.88' }),
    ]);
    const detail = (await h.call('get_recurring_charges', { include_sensitive_detail: true })) as { recurring: { merchant: string }[] };
    expect(detail.recurring.map((s) => s.merchant)).toContain('Sample Pharmacy');
  });

  it('marks members so query_transactions shows is_recurring', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    const t = (await h.call('query_transactions', { limit: 100 })) as { transactions: { raw_description: string; is_recurring: boolean }[] };
    // One month of data: nothing can be recurring yet.
    expect(t.transactions.some((x) => x.is_recurring)).toBe(false);
  });
});

describe('get_cash_flow', () => {
  it('reports inflow, outflow, net and savings rate with transfers excluded', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    const r = (await h.call('get_cash_flow', { from: '2026-11-01', to: '2026-11-30' })) as {
      periods: { period: string; inflow_cents: number; outflow_cents: number; net_cents: number; savings_rate: number }[];
      coverage_warning: unknown;
    };
    // Outflow excludes the $640.25 Visa payment (a transfer by the default rules).
    expect(r.periods).toEqual([
      expect.objectContaining({ period: '2026-11', inflow_cents: 430012, outflow_cents: -69985, net_cents: 360027, savings_rate: Math.round((360027 / 430012) * 10000) / 10000 }),
    ]);
    expect(r.coverage_warning).toBeNull();
    const withTransfers = (await h.call('get_cash_flow', { include_transfers: true, granularity: 'quarter' })) as { periods: { period: string; outflow_cents: number }[] };
    expect(withTransfers.periods).toEqual([expect.objectContaining({ period: '2026-Q4', outflow_cents: -134010 })]);
  });

  it('savings_rate is null with no inflow', async () => {
    const h = await createHarness();
    seed(h, [{ date: '2026-03-02', cents: -500, desc: 'X' }]);
    const r = (await h.call('get_cash_flow', { granularity: 'year' })) as { periods: { period: string; savings_rate: number | null }[] };
    expect(r.periods).toEqual([expect.objectContaining({ period: '2026', savings_rate: null })]);
  });
});

describe('coverage', () => {
  async function gappy(): Promise<Harness> {
    const h = await createHarness();
    const db = h.ctx.db;
    db.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('a1','TD','chequing','x')`).run();
    const batch = db.prepare(
      `INSERT INTO ingest_batches (batch_id, account_id, source_path, source_sha256, parser_id, parser_version, period_from, period_to,
         period_source, balance_reconciles, rows_parsed, rows_inserted, rows_failed, ingested_at)
       VALUES (?, 'a1', 'x', ?, 'p', 1, ?, ?, 'statement', 1, 0, 0, 0, 'x')`,
    );
    batch.run('b1', 's1', '2026-01-15', '2026-02-14'); // touches Jan and Feb
    batch.run('b2', 's2', '2026-04-15', '2026-05-14'); // touches Apr and May
    return h;
  }

  it('get_coverage_gaps reports months with no statement', async () => {
    const h = await gappy();
    expect(await h.call('get_coverage_gaps')).toEqual({
      possible_continuations: [],
      accounts_not_on_file: [],
      gaps: [{ account_id: 'a1', coverage: { from: '2026-01-15', to: '2026-05-14' }, missing_months: ['2026-03'], uncovered_days: [{ from: '2026-02-15', to: '2026-02-28' }, { from: '2026-04-01', to: '2026-04-14' }] }],
      balance_breaks: [],
    });
    const wider = (await h.call('get_coverage_gaps', { from: '2025-12-01', to: '2026-06-30' })) as { gaps: { missing_months: string[] }[] };
    expect(wider.gaps[0]?.missing_months).toEqual(['2025-12', '2026-03', '2026-06']);
  });

  it('aggregates over a range with missing months carry a coverage_warning', async () => {
    const h = await gappy();
    const s = (await h.call('get_spending_summary', { from: '2026-01-01', to: '2026-05-31', group_by: 'month' })) as {
      coverage_warning: { codes: string[]; missing_months: { account_id: string; months: string[] }[] } | null;
    };
    expect(s.coverage_warning).toMatchObject({ codes: ['missing_months', 'partial_months'], missing_months: [{ account_id: 'a1', months: ['2026-03'] }] });
    const ok = (await h.call('get_spending_summary', { from: '2026-04-15', to: '2026-05-14', group_by: 'month' })) as { coverage_warning: unknown };
    expect(ok.coverage_warning).toBeNull();
  });
});

describe('get_balance_history', () => {
  it('returns statement closing balances', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    expect(await h.call('get_balance_history', { account_id: 'td-chequing' })).toEqual({
      account_id: 'td-chequing',
      balances: [{ date: '2026-11-30', balance_cents: 546002, balance_display: '$5,460.02', source: 'statement' }],
      coverage_warning: null,
    });
    expect(await h.callError('get_balance_history', { account_id: 'nope' })).toMatch(/unknown account/);
  });
});

describe('find_anomalies', () => {
  async function history(): Promise<Harness> {
    const h = await createHarness();
    const groceries = [5210, 6120, 5875, 4990, 6400, 5530, 6010, 5760, 5345, 6230].map((c, i) => ({
      date: addDays('2026-08-01', i * 7),
      cents: -c,
      desc: 'SAMPLE GROCER',
      merchant: 'Sample Grocer',
      category: 'Groceries',
    }));
    seed(h, [
      ...groceries,
      { date: '2026-11-10', cents: -41000, desc: 'SAMPLE GROCER', merchant: 'Sample Grocer', category: 'Groceries' }, // outlier
      { date: '2026-11-12', cents: -3499, desc: 'SAMPLE SHOP', merchant: 'Sample Shop' },
      { date: '2026-11-12', cents: -3499, desc: 'SAMPLE SHOP', merchant: 'Sample Shop' }, // duplicate
      { date: '2026-11-20', cents: -89900, desc: 'NEW SAMPLE ELECTRONICS', merchant: 'New Sample Electronics' }, // new + large
      ...Array.from({ length: 5 }, (_, i) => ({ date: addMonths('2026-07-04', i), cents: i < 4 ? -1999 : -2499, desc: 'SAMPLE APP', merchant: 'Sample App', category: 'Subscriptions' })),
    ]);
    return h;
  }

  type Found = { anomalies: { reason: string; date: string; amount_cents: number; z_score: number | null; category_median_cents: number | null; detail: Record<string, unknown> }[] };

  it('flags each kind, with the statistic that tripped', async () => {
    const h = await history();
    const r = (await h.call('find_anomalies', { from: '2026-11-01', to: '2026-11-30' })) as Found;
    const by = (reason: string): Found['anomalies'] => r.anomalies.filter((a) => a.reason === reason);
    expect(by('amount_outlier_for_category')).toEqual([
      // Median of all eleven grocery charges, the outlier included (robust to it).
      expect.objectContaining({ date: '2026-11-10', amount_cents: -41000, category_median_cents: -5875 }),
    ]);
    expect(by('amount_outlier_for_category')[0]?.z_score).toBeGreaterThan(3.5);
    expect(by('possible_duplicate_charge')).toEqual([expect.objectContaining({ date: '2026-11-12', amount_cents: -3499 })]);
    expect(by('new_merchant_large_amount')).toEqual([expect.objectContaining({ date: '2026-11-20', amount_cents: -89900 })]);
    expect(by('recurring_amount_jump')).toEqual([
      expect.objectContaining({ date: '2026-11-04', detail: expect.objectContaining({ from_cents: -1999, to_cents: -2499, change_cents: -500 }) }),
    ]);
  });

  it('flags nothing outside the range', async () => {
    const h = await history();
    const r = (await h.call('find_anomalies', { from: '2026-08-01', to: '2026-08-31' })) as Found;
    expect(r.anomalies).toEqual([]);
  });

  it('rejects an inverted range', async () => {
    const h = await createHarness();
    expect(await h.callError('find_anomalies', { from: '2026-12-01', to: '2026-11-01' })).toMatch(/after/);
  });
});
