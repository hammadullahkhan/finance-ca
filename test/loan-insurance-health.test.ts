/**
 * Built-in Insurance and Loan Payment categories, including for a database
 * whose owner had already made them; and health purchases filed under Health
 * itself, whose shop names were shown.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Categorizer } from '../src/categorize/engine.js';
import { createApp } from '../src/app.js';
import { seedDefaultCategories } from '../src/store/repositories/categories.js';
import { createHarness, type Harness } from './helpers/harness.js';

const ingest = (h: Harness, csv: string): Promise<unknown> =>
  h.call('ingest_statement', { path: h.putStatement('inbox/a.csv', csv), bank: 'TD', format: 'chequing_csv' });
const row = (h: Harness, name: string): unknown => h.ctx.db.prepare(`SELECT parent, is_discretionary FROM categories WHERE name = ?`).get(name);

describe('insurance and loan payments', () => {
  it('common wording is recognized, and better-known wording still wins', async () => {
    const c = Categorizer.load((await createHarness()).ctx.db);
    const expected: [string, string | null][] = [
      ['FAKE MUTUAL INSURANCE', 'Insurance'],
      ['ASSURANCE VIE FICTIVE', 'Insurance'],
      ['FAKE AUTO INSURANCE', 'Auto Insurance'],
      ['ASSURANCE AUTO FICTIVE', 'Auto Insurance'],
      ['FAKE HOME INSURANCE', 'Home Insurance'],
      ['FAKE HOME & AUTO INSURANCE', 'Insurance'],
      ['LN PYMT', 'Loan Payment'],
      ['STUDENT LOAN', 'Loan Payment'],
      ['FAKE BANK LOAN PAYMENT', 'Loan Payment'],
      ['PRET AUTO', 'Loan Payment'],
      ['MORTGAGE LOAN PAYMENT', 'Mortgage/Rent'],
      ['EMPLOYMENT INSURANCE', 'Benefits'],
      ['ASSURANCE-EMPLOI', 'Benefits'],
      ['FAKE DENTAL INSURANCE', 'Dental'],
      ['PERSONAL LOAN ADVANCE', null],
      ['INS MARKET #12', null],
    ];
    expect(expected.map(([d]) => [d, c.categorize(d).category])).toEqual(expected);
  });

  it('count as bills', async () => {
    const h = await createHarness();
    await ingest(h, '11/02/2026,LN PYMT,50.00,,950.00\n11/03/2026,FAKE MUTUAL INSURANCE,20.00,,930.00\n');
    const r = (await h.call('get_bills')) as { bills: { category: string }[] };
    expect(r.bills.map((b) => b.category).sort()).toEqual(['Insurance', 'Loan Payment']);
  });

  it('a category the user had made becomes the built-in one, keeping its rows and rules', async () => {
    const h = await createHarness();
    h.ctx.db.prepare(`UPDATE categories SET parent = NULL, is_discretionary = 1 WHERE name IN ('Insurance', 'Loan Payment')`).run();
    h.ctx.db.prepare(`INSERT INTO categories (name, parent, is_discretionary, created_at) VALUES ('Pet Insurance', 'Insurance', 1, 'x')`).run();
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Fake Marlow', category: 'Loan Payment' });
    await ingest(h, '11/02/2026,FAKE MARLOW,50.00,,950.00\n');
    const before = h.ctx.db.prepare(`SELECT * FROM transactions`).all();
    seedDefaultCategories(h.ctx.db, h.ctx.clock);
    expect(row(h, 'Loan Payment')).toEqual({ parent: 'Financial', is_discretionary: 0 });
    // With sub-categories of its own it stays at the top: the tree is two levels deep.
    expect(row(h, 'Insurance')).toEqual({ parent: null, is_discretionary: 1 });
    expect(h.ctx.db.prepare(`SELECT * FROM transactions`).all()).toEqual(before);
  });
});

describe('purchases filed under Health itself or a sub-category added to it', () => {
  const texts = async (h: Harness): Promise<string> => {
    const out = [await h.call('query_transactions'), await h.call('get_spending_summary', { group_by: 'merchant' }), await h.call('get_spending_summary', { group_by: 'category' }), await h.call('list_categories')];
    return JSON.stringify(out);
  };
  const csv = '11/02/2026,FAKE MARLOW,50.00,,950.00\n11/03/2026,SAMPLE OAKDALE,20.00,,930.00\n';
  const file = async (h: Harness): Promise<void> => {
    await ingest(h, csv);
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Marlow', category: 'Health' });
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Oakdale', category: 'Fertility', create_category: true, parent: 'Health' });
  };

  it('hide the shop name, and the rule that names it', async () => {
    const h = await createHarness();
    await file(h);
    const shown = await texts(h);
    expect(shown).not.toMatch(/marlow|oakdale/i);
    const r = (await h.call('query_transactions', { include_sensitive_detail: true })) as { transactions: { merchant: string }[] };
    expect(r.transactions.map((t) => t.merchant).sort()).toEqual(['Fake Marlow', 'Sample Oakdale']);
  });

  it('also after a restart', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'mcf-test-')), 'a.db');
    const h = await createHarness({}, { dbPath });
    await file(h);
    h.ctx.db.close();
    const again = createApp(h.home, { dbPath });
    const flags = again.db.prepare(`SELECT name FROM categories WHERE is_sensitive = 1 ORDER BY name`).pluck().all();
    again.db.close();
    expect(flags).toEqual(['Dental', 'Fertility', 'Health', 'Pharmacy', 'Practitioners', 'Vision']);
  });

  it('a setting that names only some of them covers only those', async () => {
    const h = await createHarness({ sensitive_categories: ['Dental'] });
    await file(h);
    expect(await texts(h)).toMatch(/marlow/i);
  });
});
