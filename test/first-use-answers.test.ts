/**
 * What a new user runs into: a category named a little differently, a rule
 * that matches nothing, a file that is not a statement, and a loan part-way
 * through. Merchants and amounts are invented; the test clock is 2026-12-10.
 */
import { describe, expect, it } from 'vitest';
import { Categorizer } from '../src/categorize/engine.js';
import { createHarness, type Harness } from './helpers/harness.js';

const CSV = '11/02/2026,FAKE MARLOW INC,50.00,,950.00\n11/03/2026,SAMPLE OAKDALE,20.00,,930.00\n';
const stored = async (settings = {}): Promise<Harness> => {
  const h = await createHarness(settings);
  await h.call('ingest_statement', { path: h.putStatement('inbox/a.csv', CSV), bank: 'TD', format: 'chequing_csv' });
  return h;
};
const rule = (h: Harness, pattern: string, category: string, match_type = 'merchant_contains'): Promise<unknown> => h.call('set_category_rule', { match_type, pattern, category });

describe('set_category_rule', () => {
  it('lists the categories when the name is not one, and stores nothing', async () => {
    const h = await stored();
    const err = await h.callError('set_category_rule', { match_type: 'merchant_contains', pattern: 'Marlow', category: 'Rent' });
    expect(err).toMatch(/category Rent does not exist; the categories are: .*Groceries, .*Mortgage\/Rent, .*If none of them fits, pass create_category/);
    expect(err).not.toMatch(/Uncategorized|Housing/);
    expect(((await h.call('list_categories', { include_rules: true })) as { user_rules: unknown[] }).user_rules).toEqual([]);
  });

  it('says when a rule matches nothing, with the stored names that differ only in spacing or punctuation', async () => {
    const h = await stored();
    expect(await rule(h, 'fakemarlow', 'Shopping')).toMatchObject({ transactions_affected: 0, note: expect.stringContaining('No stored transaction matches'), similar_merchants: ['Fake Marlow Inc'] });
    expect(await rule(h, 'Nowhere', 'Shopping')).toMatchObject({ similar_merchants: [] });
    expect(await rule(h, '^NOWHERE$', 'Shopping', 'description_regex')).toMatchObject({ similar_merchants: [] });
    await rule(h, 'Fake Marlow', 'Shopping');
    // Matches, and changes nothing because it was already so: nothing to explain.
    expect(await rule(h, 'Marlow', 'Shopping')).not.toHaveProperty('note');
  });

  it('never names a hidden purchase', async () => {
    const h = await stored();
    await rule(h, 'Marlow', 'Pharmacy');
    expect(await rule(h, 'fakemarlow', 'Shopping')).toMatchObject({ similar_merchants: [] });
    const all = await stored({ redact_merchants: true });
    expect(await rule(all, 'fakemarlow', 'Shopping')).not.toHaveProperty('similar_merchants');
  });
});

describe('ingest_statement', () => {
  it('says what to do with a picture, an unknown export and a path outside the folder', async () => {
    const h = await createHarness();
    expect(await h.call('ingest_statement', { path: h.putStatement('inbox/stub.png', 'x') })).toMatchObject({ status: 'needs_reading', message: expect.stringMatching(/no OCR.*transcription.*record_income_slip/), picture_attached: true });
    expect(await h.call('ingest_statement', { path: h.putStatement('inbox/stub.docx', 'x') })).toMatchObject({ status: 'needs_bank', message: expect.stringMatching(/not a bank export.*record_income_slip/) });
    expect(await h.call('ingest_statement', { path: h.putStatement('inbox/other.csv', 'a,b\n1,2\n') })).toMatchObject({ status: 'needs_bank', message: expect.stringMatching(/OFX, QFX or QBO/) });
    expect(await h.callError('ingest_statement', { path: 'a.csv' })).toMatch(/Only files in inbox\/ are read: list_pending_statements gives their paths/);
  });
});

it('rent, hydro and loan lines need no rule', async () => {
  const c = Categorizer.load((await createHarness()).ctx.db);
  const expected: [string, string | null][] = [
    ['SAMPLE LANDLORD RENT', 'Mortgage/Rent'],
    ['LOYER FICTIF', 'Mortgage/Rent'],
    ['FAKETOWN HYDRO', 'Utilities'],
    ['FAKETOWN UTILITIES', 'Utilities'],
    ['FAKE FINANCE LOAN', 'Loan Payment'],
    ['FAKE RENT A CAR', null],
    ['FAKE TOOL RENT', null],
    ['E-TRANSFER RENT', null],
    ['RENT DEPOSIT', null],
    ['FAKE LOAN OFFICE SUPPLY', null],
  ];
  expect(expected.map(([d]) => [d, c.categorize(d).category])).toEqual(expected);
});

it('what is left of a loan counts from today, not from the day it was taken out', async () => {
  const h = await createHarness();
  await h.call('upsert_account_facts', {
    account_id: 'car',
    create_account: { institution: 'Other', kind: 'loan' },
    facts: { original_principal_cents: 1200000, rate_percent: 0, payment_frequency: 'monthly', amortization_months: 60, term_start_date: '2026-06-01', term_end_date: '2031-06-01' },
  });
  // Six payments of 200.00 made, July to December. Doubling the 54 left halves them; the six made are not doubled.
  expect(await h.call('project_mortgage', { account_id: 'car', extra_monthly_cents: 20000, schedule: 'none' })).toMatchObject({
    counted_from: '2026-12-10',
    baseline: { months_to_payoff: 54, payments: 54, payoff_date: '2031-06-01' },
    scenario: { months_to_payoff: 27, payments: 27, payoff_date: '2029-03-01' },
    months_saved_vs_baseline: 27,
  });
  expect(await h.call('get_mortgage_summary', { account_id: 'car' })).toMatchObject({ scheduled_balance_today_cents: -1080000, amortization_months_remaining: 54, total_interest_remaining_cents: 0 });
  await h.call('upsert_account_facts', { account_id: 'car', facts: { rate_percent: 6 } });
  const s = (await h.call('get_mortgage_summary', { account_id: 'car' })) as { total_interest_remaining_cents: number; interest_to_term_end_cents: number };
  const p = (await h.call('project_mortgage', { account_id: 'car', schedule: 'full' })) as { baseline: { total_interest_cents: number; schedule: { date: string; interest_cents: number }[] } };
  const toPay = p.baseline.schedule.filter((r) => r.date > '2026-12-10').reduce((n, r) => n + r.interest_cents, 0);
  expect(p.baseline.schedule).toHaveLength(60);
  expect([s.total_interest_remaining_cents, p.baseline.total_interest_cents]).toEqual([toPay, toPay]);
  expect(s.interest_to_term_end_cents).toBe(s.total_interest_remaining_cents);
});

it('a tax estimate without CPP and EI points at the pay stub on file', async () => {
  const h = await createHarness();
  const ask = async (): Promise<string> => JSON.stringify(((await h.call('estimate_tax', { tax_year: 2026, employment_income_cents: 5000000 })) as { requires_user_input: string[] }).requires_user_input);
  expect(await ask()).not.toContain('get_income_and_tax_summary');
  await h.call('record_income_slip', { tax_year: 2026, payer: 'Sample', kind: 'pay_stub', as_of_date: '2026-11-30', employment_income_cents: 4500000, income_tax_deducted_cents: 700000, cpp_cents: 200000 });
  expect(await ask()).toContain('get_income_and_tax_summary');
});
