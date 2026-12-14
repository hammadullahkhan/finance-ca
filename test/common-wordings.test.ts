/**
 * Wordings a Canadian household meets that had no category: federal deposits,
 * card interest and fees, and the payments behind a tax deduction, which made
 * list_potential_deductions silently too low. Invented names throughout.
 */
import { describe, expect, it } from 'vitest';
import { Categorizer } from '../src/categorize/engine.js';
import { seedDefaultCategories } from '../src/store/repositories/categories.js';
import { createHarness, type Harness } from './helpers/harness.js';

const ingest = (h: Harness, csv: string): Promise<unknown> =>
  h.call('ingest_statement', { path: h.putStatement('inbox/a.csv', csv), bank: 'TD', format: 'chequing_csv' });

describe('common wordings', () => {
  it('get a category, and look-alikes do not', async () => {
    const c = Categorizer.load((await createHarness()).ctx.db);
    const expected: [string, string | null][] = [
      ['CANADA         FPT', 'Benefits'],
      ['CANADA CHILD BEN', 'Benefits'],
      ['GST        GST', 'Benefits'],
      ['ONTARIO TRILLIUM BENEFIT', 'Benefits'],
      ['CANADA RIT', 'Income Tax'],
      // OFX files carry a memo after the name.
      ['CANADA FPT EFT CREDIT', 'Benefits'],
      ['CANADA PRO DIRECT DEPOSIT', 'Benefits'],
      ['CANADA PRO SHOP', null],
      ['FAKETOWN DAYCARE', 'Childcare'],
      ['GARDERIE FICTIVE', 'Childcare'],
      ['FAKETOWN DOG DAYCARE', 'Pets'],
      ['FAKETOWN HOSPITAL FOUNDATION', 'Donations'],
      ['SALVATION ARMY THRIFT', null],
      ['FAKETOWN UNIVERSITY TUITION', 'Tuition'],
      ['FAKETOWN UNIVERSITY PARKING FEES', 'Parking'],
      ['UNION DUES LOCAL 0', 'Union Dues'],
      ['FAKETOWN MOVERS', 'Moving'],
      ['CONDO FEES FAKETOWN', 'Condo Fees'],
      ['RETAIL INTEREST', 'Interest'],
      ['CASH INTEREST', 'Interest'],
      ['CASH ADVANCE', 'Cash Withdrawal'],
      ['CASH ADVANCE FEE', 'Bank Fees'],
      ['FOREIGN TRANSACTION FEE', 'Bank Fees'],
      // A vet is not a medical expense.
      ['FAKETOWN ANIMAL HOSPITAL', 'Pets'],
      ['FAKETOWN HOSPITAL', 'Practitioners'],
      ['SUN LIFE CLAIMS', 'Health'],
      ['SUN LIFE INSURANCE', 'Insurance'],
      // The tax software is not an investment, which would leave it out of spending as a transfer.
      ['WEALTHSIMPLE TAX', null],
      ['WEALTHSIMPLE INVEST', 'Investments'],
      ['FAKETOWN GYM', 'Fitness'],
      ['SAMPLE FITNESS  PAY', 'Payroll'],
      ['FAKETOWN BARBERSHOP', 'Personal Care'],
      ['FAKE PETS DEPOT', 'Pets'],
      ['FAKE PETS DEPOSIT', null],
    ];
    expect(expected.map(([d]) => [d, c.categorize(d).category])).toEqual(expected);
  });

  it('built-in rules apply in the same order in an upgraded database as in a new one', async () => {
    const h = await createHarness();
    // Every rule here matches two built-in ones of the same priority; a later version added the one that should lose.
    const texts = ['FAKETOWN HOSPITAL FOUNDATION DENTAL', 'CASH ADVANCE FEE', 'FAKETOWN ANIMAL HOSPITAL', 'CONDO INSURANCE AUTO'];
    const answers = (): (string | null)[] => texts.map((t) => Categorizer.load(h.ctx.db).categorize(t).category);
    const fresh = answers();
    for (const { rule_id } of h.ctx.db.prepare(`SELECT rule_id FROM category_rules WHERE is_user_defined = 0 AND match_type = 'description_regex'`).all() as { rule_id: string }[]) {
      h.ctx.db.prepare(`UPDATE category_rules SET created_at = '2099-01-01' WHERE rule_id = ?`).run(rule_id);
      expect([rule_id, ...answers()]).toEqual([rule_id, ...fresh]);
      h.ctx.db.prepare(`UPDATE category_rules SET created_at = '2026-01-01' WHERE rule_id = ?`).run(rule_id);
    }
  });

  it("a category the user had made as 'pets' becomes the built-in Pets, rows and rules included", async () => {
    const h = await createHarness();
    const db = h.ctx.db;
    db.prepare(`DELETE FROM category_rules WHERE category = 'Pets'`).run();
    db.prepare(`DELETE FROM categories WHERE name = 'Pets'`).run();
    await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'Marlow', category: 'pets', create_category: true });
    db.prepare(`INSERT INTO categories (name, parent, is_discretionary, created_at) VALUES ('Fish', 'pets', 1, 'x')`).run();
    await ingest(h, '11/02/2026,FAKE MARLOW,50.00,,950.00\n');
    seedDefaultCategories(db, h.ctx.clock);
    const names = (db.prepare(`SELECT name, parent FROM categories WHERE lower(name) IN ('pets', 'fish') ORDER BY name`).all() as { name: string; parent: string | null }[]).map((r) => [r.name, r.parent]);
    expect(names[0]).toEqual(['Fish', 'Pets']);
    expect(names.map(([n]) => n)).toEqual(['Fish', 'Pets']);
    expect(db.prepare(`SELECT category FROM transactions`).pluck().all()).toEqual(['Pets']);
    expect(db.prepare(`SELECT category FROM category_rules WHERE is_user_defined = 1`).pluck().all()).toEqual(['Pets']);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});

describe('list_potential_deductions', () => {
  it('covers every line it promises, nets insurer claims off medical, and says what has no category', async () => {
    const h = await createHarness();
    await ingest(
      h,
      [
        '02/02/2026,FAKETOWN DAYCARE,500.00,,9500.00',
        '02/03/2026,FAKETOWN UNIVERSITY TUITION,400.00,,9100.00',
        '02/04/2026,UNION DUES LOCAL 0,30.00,,9070.00',
        '02/05/2026,FAKETOWN MOVERS,200.00,,8870.00',
        '02/06/2026,FAKETOWN FOOD BANK,20.00,,8850.00',
        '02/07/2026,FAKETOWN DENTAL,100.00,,8750.00',
        '02/08/2026,SUN LIFE CLAIMS,,80.00,8830.00',
        '02/09/2026,FAKE MARLOW,15.00,,8815.00',
      ].join('\n') + '\n',
    );
    const r = (await h.call('list_potential_deductions', { tax_year: 2026 })) as {
      potential_deductions: { key: string; cra_line: string; total_cents: number }[];
      uncategorized: unknown;
    };
    expect(r.potential_deductions.map((d) => [d.key, d.cra_line, d.total_cents])).toEqual([
      ['childcare', '21400', 50000],
      ['medical', '33099', 2000],
      ['donations', '34900', 2000],
      ['tuition', '32300', 40000],
      ['union_dues', '21200', 3000],
      ['moving', '21900', 20000],
    ]);
    expect(r.uncategorized).toEqual({ total_cents: 1500, total_display: '$15.00', txn_count: 1 });
  });
});
