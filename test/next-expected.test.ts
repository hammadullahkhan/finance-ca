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
