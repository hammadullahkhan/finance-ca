/**
 * "What is coming up this month?" needs each recurring charge's next date. The detector already knew when the next
 * charge was due (that is how appears_active is decided) but did not say, so the model did the date arithmetic, which
 * goes wrong at month ends. next_expected_date is last_seen plus one interval, on the usual day of the month.
 */
import { describe, expect, it } from 'vitest';
import { nextExpected } from '../src/analysis/recurring.js';
import { createHarness } from './helpers/harness.js';

describe('nextExpected', () => {
  it('a monthly charge keeps its usual day, through short months', () => {
    expect(nextExpected('monthly', ['2026-01-31', '2026-02-28', '2026-03-31'], '2026-03-31')).toBe('2026-04-30');
    expect(nextExpected('monthly', ['2026-01-31', '2026-02-28', '2026-03-31', '2026-04-30'], '2026-04-30')).toBe('2026-05-31');
    expect(nextExpected('monthly', ['2025-12-31', '2026-01-31'], '2026-01-31')).toBe('2026-02-28');
    expect(nextExpected('monthly', ['2028-01-30', '2028-02-29'], '2028-02-29')).toBe('2028-03-30');
  });

  it('a charge posted a day late once still comes on its usual day', () => {
    expect(nextExpected('monthly', ['2026-09-03', '2026-10-03', '2026-11-04'], '2026-11-04')).toBe('2026-12-03');
  });

  it('longer cadences count months, the year turning; shorter ones count days', () => {
    expect(nextExpected('quarterly', ['2026-05-15', '2026-08-15', '2026-11-15'], '2026-11-15')).toBe('2027-02-15');
    expect(nextExpected('annual', ['2025-02-28', '2026-02-28'], '2026-02-28')).toBe('2027-02-28');
    expect(nextExpected('semi_annual', ['2026-06-01', '2026-12-01'], '2026-12-01')).toBe('2027-06-01');
    expect(nextExpected('bimonthly', ['2026-09-10', '2026-11-10'], '2026-11-10')).toBe('2027-01-10');
    expect(nextExpected('weekly', [], '2026-12-29')).toBe('2027-01-05');
    expect(nextExpected('biweekly', [], '2026-12-25')).toBe('2027-01-08');
  });
});

describe('get_recurring_charges next_expected_date', () => {
  it('is given for an active charge and null for one that stopped', async () => {
    const h = await createHarness();
    let bal = 100000;
    const lines: string[] = [];
    const add = (d: string, desc: string, cents: number): void => {
      bal -= cents;
      lines.push(`${d},${desc},${(cents / 100).toFixed(2)},,${(bal / 100).toFixed(2)}`);
    };
    for (const m of ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11']) {
      add(`${m}/03/2026`, 'SAMPLE STREAMING CO', 1699);
      if (Number(m) <= 4) add(`${m}/20/2026`, 'OLD GYM CLUB', 4500);
    }
    lines.sort();
    // Rebuild balances in date order.
    bal = 100000;
    const sorted = lines.map((l) => {
      const [d, desc, out] = l.split(',');
      bal -= Math.round(Number(out) * 100);
      return `${d},${desc},${out},,${(bal / 100).toFixed(2)}`;
    });
    await h.call('ingest_statement', { path: h.putStatement('td.csv', sorted.join('\n') + '\n'), bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('get_recurring_charges', {})) as { recurring: { merchant: string; appears_active: boolean; next_expected_date: string | null }[] };
    const byName = Object.fromEntries(r.recurring.map((x) => [x.merchant, x]));
    expect(Object.values(byName).find((x) => /STREAMING/i.test(x.merchant))).toMatchObject({ appears_active: true, next_expected_date: '2026-12-03' });
    const gym = Object.values(byName).find((x) => /GYM/i.test(x.merchant));
    expect(gym).toBeDefined();
    expect(gym).toMatchObject({ appears_active: false });
    expect(gym?.next_expected_date ?? null).toBeNull();
  });
});

describe('get_bills next_expected_date', () => {
  it('a bill paid on a regular cadence has one; a one-off bill does not', async () => {
    const h = await createHarness();
    let bal = 500000;
    const lines: string[] = [];
    for (const m of ['06', '07', '08', '09', '10', '11']) {
      bal -= 8500;
      lines.push(`${m}/14/2026,BELL CANADA PAYMENT,85.00,,${(bal / 100).toFixed(2)}`);
    }
    bal -= 30000;
    lines.push(`11/20/2026,ROGERS ONE TIME FEE,300.00,,${(bal / 100).toFixed(2)}`);
    await h.call('ingest_statement', { path: h.putStatement('td.csv', lines.join('\n') + '\n'), bank: 'TD', format: 'chequing_csv' });
    const r = (await h.call('get_bills', {})) as { bills: { payee: string; cadence: string | null; next_expected_date: string | null; recurring_id: string | null }[] };
    expect(r.bills.find((b) => b.payee === 'Bell')).toMatchObject({ cadence: 'monthly', next_expected_date: '2026-12-14', recurring_id: expect.stringMatching(/^rc_/) });
    expect(r.bills.find((b) => b.payee === 'Rogers')).toMatchObject({ cadence: null, next_expected_date: null, recurring_id: null });
  });
});

describe('semi-monthly next date', () => {
  it('alternates between the usual day in each half of the month', () => {
    const dates = ['2026-09-15', '2026-09-30', '2026-10-15', '2026-10-31', '2026-11-13', '2026-11-30'];
    expect(nextExpected('semi_monthly', dates, '2026-11-30')).toBe('2026-12-15');
    expect(nextExpected('semi_monthly', dates.slice(0, 5), '2026-11-13')).toBe('2026-11-30');
    expect(nextExpected('semi_monthly', ['2027-01-15', '2027-01-31', '2027-02-15'], '2027-02-15')).toBe('2027-02-28');
    expect(nextExpected('semi_monthly', ['2026-12-31', '2027-01-15'], '2026-12-31')).toBe('2027-01-15');
  });

  it('falls back to 15 days when one half of the month has no charge yet', () => {
    expect(nextExpected('semi_monthly', ['2026-11-01', '2026-11-03'], '2026-11-03')).toBe('2026-11-18');
  });
});

describe('get_recurring_charges direction in', () => {
  it('finds pay and a monthly benefit with their next dates; charges stay out of it', async () => {
    const h = await createHarness();
    const rows: [string, string, number][] = [];
    for (let d = '2026-06-05'; d <= '2026-12-04'; ) {
      rows.push([d, 'PAYROLL DEP SAMPLE EMPLOYER', 215000]);
      const t = new Date(`${d}T00:00:00Z`);
      t.setUTCDate(t.getUTCDate() + 14);
      d = t.toISOString().slice(0, 10);
    }
    for (const m of ['06', '07', '08', '09', '10', '11']) {
      rows.push([`2026-${m}-20`, 'CANADA CCB', 30000]);
      rows.push([`2026-${m}-03`, 'SAMPLE STREAMING CO', -1699]);
    }
    rows.sort((a, b) => a[0].localeCompare(b[0]));
    let bal = 100000;
    const csv = rows
      .map(([d, desc, c]) => {
        bal += c;
        const amt = (Math.abs(c) / 100).toFixed(2);
        return `${d.slice(5, 7)}/${d.slice(8, 10)}/${d.slice(0, 4)},${desc},${c < 0 ? amt : ''},${c > 0 ? amt : ''},${(bal / 100).toFixed(2)}`;
      })
      .join('\n');
    await h.call('ingest_statement', { path: h.putStatement('td.csv', csv + '\n'), bank: 'TD', format: 'chequing_csv' });
    type R = { recurring: { merchant: string; cadence: string; typical_amount_cents: number; next_expected_date: string | null; annualized_cost_cents: number }[] };
    const income = (await h.call('get_recurring_charges', { direction: 'in' })) as R;
    expect(income.recurring.map((s) => s.merchant).sort()).toEqual(expect.arrayContaining([expect.stringMatching(/PAYROLL/i), expect.stringMatching(/CCB/i)]));
    expect(income.recurring).toHaveLength(2);
    const pay = income.recurring.find((s) => /PAYROLL/i.test(s.merchant));
    expect(pay).toMatchObject({ cadence: 'biweekly', typical_amount_cents: 215000, next_expected_date: '2026-12-18', annualized_cost_cents: 215000 * 26 });
    expect(income.recurring.find((s) => /CCB/i.test(s.merchant))).toMatchObject({ cadence: 'monthly', next_expected_date: '2026-12-20' });
    const out = (await h.call('get_recurring_charges', {})) as R;
    expect(out.recurring.map((s) => s.merchant)).toEqual([expect.stringMatching(/STREAMING/i)]);
  });
});
