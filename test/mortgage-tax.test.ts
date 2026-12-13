/**
 * Mortgage math (doc 05 §5) and the tax estimate (doc 05 §3).
 *
 * Mortgage: the reference payment below ($2,908.02/month for $500,000 at 5%,
 * 25 years, semi-annual compounding) is computed independently of the engine
 * from i = (1 + r/2)^(2/12) − 1. Validation against a real lender schedule,
 * to the cent, is the Phase 3 exit criterion and still pending.
 *
 * Tax: SYNTHETIC brackets in test/fixtures/rules/ (invented round numbers),
 * every expected value worked by hand in the comments.
 */
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { periodicRate, project, scheduledPayment, type MortgageTerms } from '../src/mortgage/engine.js';
import { createHarness, type Harness } from './helpers/harness.js';

const RULES = join(import.meta.dirname, 'fixtures', 'rules');
const harness = (): Promise<Harness> => createHarness({}, { rulesDir: RULES });

const terms = (over: Partial<MortgageTerms> = {}): MortgageTerms => ({
  balance_cents: 50000000,
  balance_as_of: '2026-01-01',
  rate_percent: 5,
  compounding: 'semi_annual',
  frequency: 'monthly',
  payment_cents: 290802,
  term_end_date: '2030-12-31',
  next_payment_date: '2026-02-01',
  ...over,
});

describe('mortgage engine', () => {
  it('converts a semi-annually compounded rate, not a monthly one', () => {
    expect(periodicRate(5, 'semi_annual', 12)).toBeCloseTo(Math.pow(1.025, 1 / 6) - 1, 15);
    expect(periodicRate(5, 'semi_annual', 12)).toBeLessThan(0.05 / 12); // the US-style rate would overcharge
  });

  it('computes the standard payment', () => {
    expect(scheduledPayment(50000000, 5, 'semi_annual', 'monthly', 300)).toBe(290802);
    expect(scheduledPayment(50000000, 5, 'semi_annual', 'biweekly', 300)).toBe(134068);
    expect(scheduledPayment(50000000, 5, 'semi_annual', 'accelerated_biweekly', 300)).toBe(145401); // monthly ÷ 2
  });

  it('amortizes to zero over the full term; principal paid equals the balance', () => {
    const p = project(terms({ term_end_date: null }));
    // The payment is rounded down to the cent, so 300 payments leave a few dollars: a small 301st clears it.
    // Whether a lender folds that into payment 300 instead is checked at the lender-schedule validation.
    expect(p.payments).toBe(301);
    expect(p.schedule.at(-1)?.payment_cents).toBeLessThan(1000);
    expect(p.schedule.at(-1)?.balance_cents).toBe(0);
    expect(p.schedule.reduce((s, r) => s + r.principal_cents + r.extra_cents, 0)).toBe(50000000);
    expect(p.schedule[0]).toMatchObject({ date: '2026-02-01', interest_cents: 206196, principal_cents: 84606 });
  });

  it('accelerated biweekly pays off years earlier than monthly (13 monthly payments a year)', () => {
    const monthly = project(terms({ term_end_date: null }));
    const accel = project(terms({ term_end_date: null, frequency: 'accelerated_biweekly', payment_cents: 145401, next_payment_date: '2026-01-15' }));
    expect(accel.months_to_payoff).toBeLessThan((monthly.months_to_payoff ?? 0) - 36);
    expect(accel.total_interest_cents).toBeLessThan(monthly.total_interest_cents ?? 0);
  });

  it('reports balance and interest at term end, and a lump sum lowers both', () => {
    const base = project(terms());
    const lump = project(terms(), { lump_sum_cents: 2000000, lump_sum_date: '2026-06-01' });
    expect(base.balance_at_term_end_cents).toBeGreaterThan(0);
    expect((base.balance_at_term_end_cents ?? 0) - (lump.balance_at_term_end_cents ?? 0)).toBeGreaterThan(2000000);
    expect(lump.total_interest_cents).toBeLessThan(base.total_interest_cents ?? 0);
  });

  it('re-amortizes at a renewal rate the caller supplies', () => {
    const base = project(terms());
    const higher = project(terms(), { rate_at_renewal_percent: 7, renewal_amortization_end: base.payoff_date ?? undefined });
    expect(higher.payment_after_renewal_cents).toBeGreaterThan(290802);
    expect(higher.total_interest_cents).toBeGreaterThan(base.total_interest_cents ?? 0);
    expect(Math.abs((higher.months_to_payoff ?? 0) - (base.months_to_payoff ?? 0))).toBeLessThanOrEqual(1);
  });

  it('flags a payment that does not cover interest', () => {
    expect(project(terms({ payment_cents: 100000 })).negative_amortization).toBe(true);
  });
});

describe('mortgage tools', () => {
  async function withMortgage(facts: Record<string, unknown>): Promise<Harness> {
    const h = await harness();
    await h.call('upsert_account_facts', {
      account_id: 'home',
      create_account: { institution: 'TD', kind: 'mortgage' },
      as_of_date: '2026-01-01',
      facts,
    });
    return h;
  }

  it('lists what is missing', async () => {
    const h = await withMortgage({ rate_percent: 5 });
    const s = (await h.call('get_mortgage_summary')) as { requires_user_input: string[] };
    expect(s.requires_user_input).toEqual(['payment_frequency', 'balance_cents (or original_principal_cents and term_start_date)']);
  });

  it('summarizes and projects from stored terms', async () => {
    const h = await withMortgage({
      original_principal_cents: 50000000,
      term_start_date: '2026-01-01',
      amortization_months: 300,
      rate_percent: 5,
      rate_type: 'fixed',
      payment_frequency: 'monthly',
      term_end_date: '2030-12-31',
      prepayment_privilege_percent: 15,
    });
    const s = (await h.call('get_mortgage_summary')) as Record<string, unknown>;
    expect(s).toMatchObject({
      current_balance_cents: -50000000,
      balance_source: 'original_principal_at_term_start',
      payment_cents: -290802,
      amortization_months_remaining: 290, // 301 at the start (see the engine test on the rounding residual), less 11 payments to December
      prepayment_privilege_annual_cents: 7500000,
      compounding: 'semi_annual',
    });
    const p = (await h.call('project_mortgage', { lump_sum_cents: 8000000, lump_sum_date: '2026-06-01', schedule: 'none' })) as Record<string, unknown>;
    expect(p).toMatchObject({ lump_sum_exceeds_annual_privilege: true });
    expect(p.months_saved_vs_baseline).toBeGreaterThan(0);
    expect(p.interest_saved_vs_baseline_cents).toBeGreaterThan(0);
  });

  it('a stated mortgage balance must be negative (money owed)', async () => {
    const h = await withMortgage({});
    expect(await h.callError('upsert_account_facts', { account_id: 'home', facts: { balance_cents: 100 } })).toMatch(/must be negative/);
    await h.call('upsert_account_facts', { account_id: 'home', facts: { balance_cents: -40000000 }, as_of_date: '2026-11-30' });
    const s = (await h.call('get_mortgage_summary')) as Record<string, unknown>;
    expect(s).toMatchObject({ current_balance_cents: -40000000, balance_as_of: '2026-11-30', balance_source: 'user_stated' });
  });
});

describe('estimate_tax (synthetic brackets)', () => {
  it('worked example: $80,000 employment income in ON', async () => {
    const h = await harness();
    const r = (await h.call('estimate_tax', { tax_year: 2026, employment_income_cents: 8000000 })) as Record<string, unknown>;
    // Federal: 10% × 50,000 + 20% × 30,000 = 11,000; credits 10% × (15,000 BPA + 1,000 employment) = 1,600 → 9,400.
    // ON: 5% × 50,000 + 10% × 30,000 = 5,500; credits 5% × 10,000 = 500 → basic 5,000; surtax 20% × (5,000 − 5,000) = 0;
    // health premium min(750, 6% × 60,000) = 750 → 5,750. Total 15,150; average 18.94%.
    expect(r).toMatchObject({
      estimate_only: true,
      rules_data_status: 'verified',
      taxable_income_cents: 8000000,
      federal: { bracket_tax_cents: 1100000, credits_cents: 160000, total_cents: 940000 },
      provincial: { bracket_tax_cents: 550000, credits_cents: 50000, basic_tax_cents: 500000, surtax_cents: 0, health_premium_cents: 75000, total_cents: 575000 },
      total_tax_cents: 1515000,
      average_rate_percent: 18.94,
      // One thousand dollars more income: fed 20% + ON 10% + surtax 20% of the ON 10% = 32%.
      marginal_rate_percent: 32,
      // One thousand dollars more RRSP deduction: fed 200 + ON 100 (surtax was already zero) = 300.
      marginal_savings_per_1000_rrsp_cents: 30000,
      unsupported: [],
    });
  });

  it('phases the federal basic personal amount down at high income', async () => {
    const h = await harness();
    const r = (await h.call('estimate_tax', { tax_year: 2026, employment_income_cents: 17500000 })) as { federal: { credits_cents: number } };
    // BPA halfway through the phase-out: 15,000 − 2,000 × ½ = 14,000; + 1,000 employment → 10% × 15,000 = 1,500.
    expect(r.federal.credits_cents).toBe(150000);
  });

  it('lists unsupported inputs and asks for missing data', async () => {
    const h = await harness();
    const r = (await h.call('estimate_tax', { tax_year: 2026, employment_income_cents: 100, capital_gains_cents: 5000 })) as { unsupported: string[] };
    expect(r.unsupported).toEqual(['capital_gains_cents']);
    const missing = (await h.call('estimate_tax', { tax_year: 2026, province: 'QC', employment_income_cents: 100 })) as { requires_user_input: string[] };
    expect(missing.requires_user_input).toEqual(['rules data: QC tax data for 2026']);
  });
});

describe('list_potential_deductions and get_net_worth', () => {
  it('reports medical as one total and only categories with spending', async () => {
    const h = await harness();
    const db = h.ctx.db;
    db.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('chq','TD','chequing','x')`).run();
    db.prepare(
      `INSERT INTO ingest_batches (batch_id, account_id, source_path, source_sha256, parser_id, parser_version, period_from, period_to, period_source,
         balance_reconciles, rows_parsed, rows_inserted, rows_failed, ingested_at)
       VALUES ('b','chq','x','s','p',1,'2025-01-01','2025-12-31','statement',1,0,0,0,'x')`,
    ).run();
    const ins = db.prepare(`INSERT INTO transactions (id, account_id, batch_id, txn_date, amount_cents, raw_description, category, natural_key) VALUES (?, 'chq', 'b', ?, ?, ?, ?, ?)`);
    ins.run('t1', '2025-03-01', -4000, 'SAMPLE PHARMACY', 'Pharmacy', 't1');
    ins.run('t2', '2025-05-01', -12000, 'SAMPLE DENTAL', 'Dental', 't2');
    ins.run('t3', '2025-06-01', 1000, 'SAMPLE DENTAL REFUND', 'Dental', 't3');
    ins.run('t4', '2025-07-01', -25000, 'SAMPLE CHARITY', 'Donations', 't4');
    const r = (await h.call('list_potential_deductions')) as { tax_year: number; potential_deductions: Record<string, unknown>[]; coverage_warning: unknown };
    expect(r.tax_year).toBe(2025);
    expect(r.potential_deductions).toEqual([
      expect.objectContaining({ key: 'medical', total_cents: 15000, txn_count: 3, cra_line: 'TEST-2' }),
      expect.objectContaining({ key: 'donations', total_cents: 25000, txn_count: 1 }),
    ]);
    expect(JSON.stringify(r)).not.toMatch(/PHARMACY|DENTAL/);
    expect(r.coverage_warning).toBeNull();
  });

  it('nets assets and liabilities and lists accounts with no recent balance', async () => {
    const h = await harness();
    await h.call('upsert_account_facts', { account_id: 'tfsa', create_account: { institution: 'TD', kind: 'tfsa' }, facts: { balance_cents: 2500000 }, as_of_date: '2026-11-30' });
    await h.call('upsert_account_facts', {
      account_id: 'home',
      create_account: { institution: 'TD', kind: 'mortgage' },
      facts: { balance_cents: -40000000, property_assessed_value_cents: 90000000 },
      as_of_date: '2026-11-30',
    });
    await h.call('upsert_account_facts', { account_id: 'old', create_account: { institution: 'RBC', kind: 'savings' }, facts: { balance_cents: 100000 }, as_of_date: '2026-06-30' });
    await h.call('upsert_account_facts', { account_id: 'rrsp', create_account: { institution: 'TD', kind: 'rrsp' } });
    const r = (await h.call('get_net_worth')) as { total_cents: number; excluded_accounts: { account_id: string; reason: string }[]; liabilities: unknown[] };
    expect(r.total_cents).toBe(2500000 - 40000000 + 90000000);
    expect(r.liabilities).toEqual([expect.objectContaining({ account_id: 'home', balance_cents: -40000000 })]);
    expect(r.excluded_accounts.map((e) => [e.account_id, e.reason])).toEqual([
      ['old', 'latest balance is not recent'],
      ['rrsp', 'no balance on or before as_of'],
    ]);
  });
});

describe('get_bills', () => {
  it('groups obligations by payee with latest and previous amounts, and returns a history', async () => {
    const h = await harness();
    const db = h.ctx.db;
    db.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('chq','TD','chequing','x')`).run();
    db.prepare(
      `INSERT INTO ingest_batches (batch_id, account_id, source_path, source_sha256, parser_id, parser_version, period_source, balance_reconciles, rows_parsed, rows_inserted, rows_failed, ingested_at)
       VALUES ('b','chq','x','s','p',1,'derived_from_rows',1,0,0,0,'x')`,
    ).run();
    const ins = db.prepare(`INSERT INTO transactions (id, account_id, batch_id, txn_date, amount_cents, raw_description, merchant, category, natural_key) VALUES (?, 'chq', 'b', ?, ?, ?, ?, ?, ?)`);
    ins.run('u1', '2026-09-15', -8500, 'SAMPLE HYDRO', 'Sample Hydro', 'Utilities', 'u1');
    ins.run('u2', '2026-10-15', -9100, 'SAMPLE HYDRO', 'Sample Hydro', 'Utilities', 'u2');
    ins.run('u3', '2026-11-15', -11200, 'SAMPLE HYDRO', 'Sample Hydro', 'Utilities', 'u3');
    ins.run('g1', '2026-11-16', -5000, 'SAMPLE GROCER', 'Sample Grocer', 'Groceries', 'g1');
    const r = (await h.call('get_bills')) as { bills: { bill_id: string; payee: string; latest_amount_cents: number; previous_amount_cents: number; payments: number }[] };
    expect(r.bills).toEqual([expect.objectContaining({ payee: 'Sample Hydro', payments: 3, latest_amount_cents: -11200, previous_amount_cents: -9100 })]);
    const hist = (await h.call('get_bills', { bill_id: r.bills[0]?.bill_id })) as { history: { amount_cents: number }[] };
    expect(hist.history.map((x) => x.amount_cents)).toEqual([-8500, -9100, -11200]);
  });
});
