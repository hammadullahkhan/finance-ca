/**
 * Common Canadian payees: utilities in every province, income-tax payments,
 * and chains that were uncategorized. Insurers are deliberately left out: the
 * same company sells home and auto policies, and guessing would misfile one.
 */
import { describe, expect, it } from 'vitest';
import { Categorizer } from '../src/categorize/engine.js';
import { createHarness } from './helpers/harness.js';

const CASES: [string, string, string | null][] = [
  ['HYDRO QUEBEC', 'Hydro-Québec', 'Utilities'],
  ['MANITOBA HYDRO', 'Manitoba Hydro', 'Utilities'],
  ['SASKPOWER', 'SaskPower', 'Utilities'],
  ['NS POWER', 'Nova Scotia Power', 'Utilities'],
  ['NB POWER', 'NB Power', 'Utilities'],
  ['ATCO GAS', 'ATCO', 'Utilities'],
  ['ÉNERGIR', 'Énergir', 'Utilities'],
  ['CRA TAX PAYMENT', 'Cra Tax Payment', 'Income Tax'],
  ['RECEIVER GENERAL FOR CANADA', 'Receiver General For Canada', 'Income Tax'],
  ['REVENU QUÉBEC', 'Revenu Quebec', 'Income Tax'],
  ['ACOMPTE PROVISIONNEL', 'Acompte Provisionnel', 'Income Tax'],
  ['SUPER C #123 LAVAL QC', 'Super C', 'Groceries'],
  ['THE BEER STORE #4021', 'The Beer Store', 'Shopping'],
  ['COUCHE-TARD #1234 MONTREAL QC', 'Couche-Tard', null],
  ['INTACT INSURANCE', 'Intact Insurance', 'Insurance'],
  ['GOVERNMENT OF CANADA', 'Government Of Canada', null],
];

describe('common Canadian payees', () => {
  it('get the expected merchant and category', async () => {
    const cat = Categorizer.load((await createHarness()).ctx.db);
    expect(CASES.map(([d]) => { const e = cat.categorize(d); return [d, e.merchant, e.category]; })).toEqual(CASES);
  });

  it('Income Tax is a default category under Financial', async () => {
    const h = await createHarness();
    const row = h.ctx.db.prepare(`SELECT parent, is_transfer FROM categories WHERE name = 'Income Tax'`).get();
    expect(row).toEqual({ parent: 'Financial', is_transfer: 0 });
  });
});
