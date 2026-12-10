/**
 * CLAUDE.md rule 9: overlapping date-range exports never double-count. The
 * same history downloaded as one file, or as several overlapping files in any
 * order, gives the same transactions, recurring charges, spending and cash
 * flow, and month-end balances that agree wherever both have one. Includes
 * identical same-day purchases, also on the days where the files overlap.
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

interface Row {
  date: string; // YYYY-MM-DD
  desc: string;
  cents: number;
}

function history(): Row[] {
  const rows: Row[] = [];
  for (let m = 1; m <= 4; m++) {
    const mm = String(m).padStart(2, '0');
    rows.push({ date: `2026-${mm}-01`, desc: 'PAYROLL SAMPLE EMPLOYER', cents: 300000 });
    rows.push({ date: `2026-${mm}-03`, desc: 'DEMO STREAMING SVC', cents: -1699 });
    for (const d of ['10', '15', '20']) {
      rows.push({ date: `2026-${mm}-${d}`, desc: 'SAMPLE COFFEE CO', cents: -450 });
      rows.push({ date: `2026-${mm}-${d}`, desc: 'SAMPLE COFFEE CO', cents: -450 }); // identical, same day
    }
    rows.push({ date: `2026-${mm}-25`, desc: 'FAKE GROCER #12', cents: -8000 - m });
  }
  return rows;
}

/** TD chequing CSV (date,description,debit,credit,balance), oldest first, with a running balance. */
function tdCsv(rows: Row[], openingCents: number): string {
  let bal = openingCents;
  const f = (c: number): string => (Math.abs(c) / 100).toFixed(2);
  return (
    rows
      .map((r) => {
        bal += r.cents;
        const [y, mo, d] = r.date.split('-');
        return `${mo}/${d}/${y},${r.desc},${r.cents < 0 ? f(r.cents) : ''},${r.cents > 0 ? f(r.cents) : ''},${f(bal)}`;
      })
      .join('\n') + '\n'
  );
}

/** Rows from..to inclusive, with the running balance they would show in a real download of that range. */
function slice(all: Row[], from: string, to: string, opening: number): string {
  const before = all.filter((r) => r.date < from).reduce((s, r) => s + r.cents, opening);
  return tdCsv(
    all.filter((r) => r.date >= from && r.date <= to),
    before,
  );
}

async function view(h: Harness): Promise<Record<string, unknown>> {
  const strip = (rows: Record<string, unknown>[]): string[] => rows.map((r) => JSON.stringify({ ...r, batch_id: undefined })).sort();
  const range = { from: '2026-01-01', to: '2026-04-30' };
  const history = (await h.call('get_balance_history', { account_id: 'td-chequing' })) as { balances: { date: string; balance_cents: number; source: string }[] };
  return {
    transactions: strip(h.ctx.db.prepare(`SELECT * FROM transactions`).all() as Record<string, unknown>[]),
    recurring: await h.call('get_recurring_charges', {}),
    spending: await h.call('get_spending_summary', { ...range, group_by: 'month' }),
    cash: await h.call('get_cash_flow', range),
    month_ends: Object.fromEntries(history.balances.filter((b) => b.source !== 'user_stated').map((b) => [b.date, b.balance_cents])),
  };
}

async function load(files: string[]): Promise<Record<string, unknown>> {
  const h = await createHarness();
  for (const [i, text] of files.entries()) {
    const r = (await h.call('ingest_statement', { path: h.putStatement(`td-${i}.csv`, text), bank: 'TD', format: 'chequing_csv' })) as { status: string };
    expect(r.status, `file ${i}`).toBe('ok');
  }
  return view(h);
}

describe('overlapping date-range exports equal one export (rule 9)', () => {
  const all = history();
  const opening = 100000;

  it('one file vs overlapping slices in several orders', async () => {
    const whole = await load([tdCsv(all, opening)]);
    const a = slice(all, '2026-01-01', '2026-02-15', opening);
    const b = slice(all, '2026-02-10', '2026-04-30', opening); // overlaps a on Feb 10–15, both with two identical coffees per day
    const c = slice(all, '2026-03-20', '2026-04-30', opening); // entirely inside b
    for (const files of [
      [a, b],
      [b, a],
      [a, b, c],
      [c, b, a],
    ]) {
      const got = await load(files);
      const { month_ends: wholeEnds, ...wholeRest } = whole as { month_ends: Record<string, number> };
      const { month_ends: gotEnds, ...gotRest } = got as { month_ends: Record<string, number> };
      expect(gotRest).toEqual(wholeRest);
      // Split files add closing points at their own ends; every date both have must agree.
      for (const [d, v] of Object.entries(wholeEnds)) if (d in gotEnds) expect(gotEnds[d], d).toBe(v);
      for (const [d, v] of Object.entries(gotEnds)) if (d in wholeEnds) expect(wholeEnds[d], d).toBe(v);
    }
  });

  it('an overlap that does not match row for row is refused, not merged', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('a.csv', slice(all, '2026-01-01', '2026-02-15', opening)), bank: 'TD', format: 'chequing_csv' });
    // Same range, but one of the two identical coffees on Feb 15 is missing.
    const rows = all.filter((r) => r.date >= '2026-02-10' && r.date <= '2026-04-30');
    const i = rows.findIndex((r) => r.date === '2026-02-15' && r.desc === 'SAMPLE COFFEE CO');
    rows.splice(i, 1);
    const before = all.filter((r) => r.date < '2026-02-10').reduce((s, r) => s + r.cents, opening);
    const r = (await h.call('ingest_statement', { path: h.putStatement('b.csv', tdCsv(rows, before)), bank: 'TD', format: 'chequing_csv' })) as {
      status: string;
      comparison?: { rows_only_stored: number };
    };
    expect(r).toMatchObject({ status: 'period_overlap', comparison: { rows_only_stored: 1 } });
  });
});
