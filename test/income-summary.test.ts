/**
 * T4 / pay stub figures (record_income_slip), the yearly income and tax
 * summary, and refunds kept apart from income in get_cash_flow.
 * All names and amounts are invented. Box numbers: CRA guide RC4120,
 * https://www.canada.ca/en/revenue-agency/services/forms-publications/publications/rc4120/employers-guide-filing-t4-slip-summary.html
 */
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const LINES: [date: string, desc: string, cents: number][] = [
  ['01/15/2026', 'PAYROLL SAMPLE EMPLOYER', 200000],
  ['01/20/2026', 'CANADA CHILD BENEFIT', 40000],
  ['02/03/2026', 'PAY TO: CRA 1234', -30000],
  ['02/10/2026', 'PROPERTY TAX SAMPLETOWN', -90000],
  ['03/05/2026', 'FAKE CLOTHING STORE', -8000],
  ['03/09/2026', 'FAKE CLOTHING STORE', 3000], // a return
  ['03/12/2026', 'REWARDS REDEMPTION', 2500],
  ['04/30/2026', 'TAX REFUND RIT', 45000],
  ['05/04/2026', 'BRANCH DEPOSIT 77', 10000], // no category
  ['06/01/2026', 'TRANSFER FROM SAVINGS', 70000],
  ['06/15/2026', 'PAYROLL SAMPLE EMPLOYER', 200000],
];

async function household(lines = LINES, settings: Record<string, unknown> = {}): Promise<Harness> {
  const h = await createHarness(settings);
  await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'FAKE CLOTHING', category: 'Shopping' });
  let bal = 500000;
  const f = (c: number): string => (Math.abs(c) / 100).toFixed(2);
  const csv = lines.map(([d, desc, c]) => `${d},${desc},${c < 0 ? f(c) : ''},${c > 0 ? f(c) : ''},${f((bal += c))}\n`).join('');
  await h.call('ingest_statement', { path: h.putStatement('chequing.csv', csv), bank: 'TD', format: 'chequing_csv' });
  return h;
}

interface Group {
  total_cents: number;
  txn_count: number;
  payers: { payer: string | null; category: string | null; total_cents: number }[];
}
interface Summary {
  slips: { payer: string; kind: string; after_deductions_cents: number }[];
  slip_totals: Record<string, number> | null;
  received: Record<string, Group>;
  received_total_cents: number;
  not_income: { refunds_and_rewards: Group; purchase_refunds_cents: number; deposits_with_no_category: Group; transfers_in_cents: number };
  taxes: Record<string, number | null>;
  worded_as_another_category: (Group & { worded_as: string })[];
  requires_user_input: string[];
}
const summary = (h: Harness, args = {}): Promise<Summary> => h.call('get_income_and_tax_summary', { tax_year: 2026, ...args }) as Promise<Summary>;

const T4 = { tax_year: 2026, payer: 'Sample Employer', kind: 't4', employment_income_cents: 520000, income_tax_deducted_cents: 80000, cpp_cents: 25000, cpp2_cents: 1000, ei_cents: 8000 };
const STUB = { ...T4, kind: 'pay_stub', as_of_date: '2026-06-15' };

describe('get_income_and_tax_summary', () => {
  it('without a slip: deposits by kind, refunds apart, and the tax taken off pay unknown rather than zero', async () => {
    const s = await summary(await household());
    expect(Object.fromEntries(Object.entries(s.received).map(([k, g]) => [k, g.total_cents]))).toEqual({
      pay: 400000,
      benefits: 40000,
      other_income: 0,
      interest: 0,
      income_of_no_stated_type: 0,
    });
    expect(s.received_total_cents).toBe(440000);
    expect(s.not_income).toMatchObject({ refunds_and_rewards: { total_cents: 2500 }, purchase_refunds_cents: 3000, deposits_with_no_category: { total_cents: 10000 }, transfers_in_cents: 70000 });
    expect(s.taxes).toEqual({
      income_tax_deducted_from_pay_cents: null,
      income_tax_paid_to_cra_cents: 30000,
      income_tax_refunded_cents: 45000,
      income_tax_net_cents: null,
      property_tax_cents: 90000,
    });
    expect(s.slip_totals).toBeNull();
    expect(s.worded_as_another_category).toEqual([]);
    expect(s.requires_user_input).toEqual([expect.stringContaining('T4 or year-to-date pay stub figures for 2026')]);
  });

  it('every dollar in is in exactly one group', async () => {
    const h = await household();
    const s = await summary(h);
    const all = h.ctx.db.prepare('SELECT SUM(amount_cents) FROM transactions WHERE amount_cents > 0').pluck().get();
    const n = s.not_income;
    expect(s.received_total_cents + n.refunds_and_rewards.total_cents + n.purchase_refunds_cents + n.deposits_with_no_category.total_cents + n.transfers_in_cents + (s.taxes.income_tax_refunded_cents ?? 0)).toBe(all);
  });

  it('with a T4: gross, deductions, and income tax net of the refund', async () => {
    const h = await household();
    await h.call('record_income_slip', T4);
    const s = await summary(h);
    // 5200.00 − (800.00 + 250.00 + 10.00 + 80.00) = 4060.00
    expect(s.slip_totals).toEqual({ employment_income_cents: 520000, income_tax_deducted_cents: 80000, cpp_cents: 26000, ei_cents: 8000, ppip_cents: 0, rpp_cents: 0, union_dues_cents: 0, after_deductions_cents: 406000 });
    // 800.00 deducted + 300.00 paid − 450.00 refunded
    expect(s.taxes).toMatchObject({ income_tax_deducted_from_pay_cents: 80000, income_tax_net_cents: 65000 });
    expect(s.requires_user_input).toEqual([]);
  });

  it('says when a pay stub is older than the last pay, and when pay has more payers than slips', async () => {
    const h = await household([...LINES, ['07/15/2026', 'PAYROLL OTHER EMPLOYER', 100000]]);
    await h.call('record_income_slip', STUB);
    expect((await summary(h)).requires_user_input).toEqual([expect.stringContaining('2 payer names'), expect.stringContaining('run to 2026-06-15, and pay was deposited up to 2026-07-15')]);
  });

  it('names a tax refund or rewards a rule filed under Income, and counts them as filed', async () => {
    const h = await household();
    await h.call('set_category_rule', { match_type: 'description_regex', pattern: 'TAX REFUND|REWARDS', category: 'Income' });
    const s = await summary(h);
    expect(s.received.income_of_no_stated_type?.total_cents).toBe(47500);
    expect(s.worded_as_another_category.map((g) => [g.worded_as, g.total_cents, g.payers[0]?.category])).toEqual([
      ['Income Tax', 45000, 'Income'],
      ['Refunds', 2500, 'Income'],
    ]);
  });

  it('withholds payers under redact_merchants, and refuses a year that has not started', async () => {
    const h = await household(LINES, { redact_merchants: true });
    expect((await summary(h)).received.pay?.payers).toEqual([expect.objectContaining({ payer: null, total_cents: 400000 })]);
    expect(await h.callError('get_income_and_tax_summary', { tax_year: 2027 })).toMatch(/has not started/);
  });
});

describe('record_income_slip', () => {
  it('a T4 replaces the pay stub of the same payer, whatever the case; a stub does not replace a T4', async () => {
    const h = await createHarness();
    await h.call('record_income_slip', STUB);
    const r = (await h.call('record_income_slip', { ...T4, payer: 'SAMPLE  employer' })) as { replaced: { kind: string } | null };
    expect(r.replaced?.kind).toBe('pay_stub');
    expect(await h.callError('record_income_slip', STUB)).toMatch(/a T4 is already recorded/);
    expect((await summary(h)).slips).toEqual([expect.objectContaining({ kind: 't4', after_deductions_cents: 406000 })]);
  });

  it('an older pay stub does not replace a later one', async () => {
    const h = await createHarness();
    await h.call('record_income_slip', STUB);
    expect(await h.callError('record_income_slip', { ...STUB, as_of_date: '2026-05-31' })).toMatch(/a pay stub to 2026-06-15 is already recorded/);
  });

  it.each([
    [{ ...STUB, as_of_date: undefined }, /needs as_of_date/],
    [{ ...STUB, as_of_date: '2025-12-31' }, /not in tax_year 2026/],
    [{ ...STUB, as_of_date: '2026-12-31' }, /after today/],
    [{ ...T4, as_of_date: '2026-06-15' }, /applies to a pay_stub/],
    [{ ...T4, tax_year: 2027 }, /has not started/],
    [{ ...T4, employment_income_cents: 5200 }, /more than the employment income/],
  ])('refuses %j', async (args, message) => {
    const h = await createHarness();
    expect(await h.callError('record_income_slip', args)).toMatch(message);
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM income_slips').pluck().get()).toBe(0);
  });

  it('masks a long number typed into the payer, and remove finds it again', async () => {
    const h = await createHarness();
    const payer = 'Acme 123456789';
    expect(await h.call('record_income_slip', { ...T4, payer })).toMatchObject({ recorded: { payer: 'Acme …6789' } });
    expect(await h.call('remove_income_slip', { tax_year: 2026, payer })).toMatchObject({ removed: { payer: 'Acme …6789' }, remaining_payers: [] });
    expect(await h.call('remove_income_slip', { tax_year: 2026, payer })).toMatchObject({ removed: null });
  });
});

describe('get_cash_flow refunds', () => {
  interface Flow {
    total: Record<string, number>;
  }
  it('are money in, but not inflow', async () => {
    const h = await household();
    const { total } = (await h.call('get_cash_flow', { from: '2026-01-01', to: '2026-12-10' })) as Flow;
    // Inflow: pay 4000 + benefit 400 + uncategorized 100. Refunds: store 30 + rewards 25 + tax 450.
    expect(total).toMatchObject({ inflow_cents: 450000, refunds_cents: 50500, outflow_cents: -128000, net_cents: 372500 });
  });

  it('a category you made that only ever received money is income, not refunds', async () => {
    const h = await household();
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'BRANCH DEPOSIT', category: 'Side Work', create_category: true });
    const { total } = (await h.call('get_cash_flow', { from: '2026-05-01', to: '2026-05-31' })) as Flow;
    expect(total).toMatchObject({ inflow_cents: 10000, refunds_cents: 0 });
    expect((await summary(h)).received.other_income?.total_cents).toBe(10000);
  });
});
