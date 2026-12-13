/**
 * Wrong or misleading answers found by running every tool on a full year of real chequing and card files.
 * The rows here are invented; only their shape (bank codes, repeats, sub-categories) follows what banks print.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Categorizer } from '../src/categorize/engine.js';
import { normalizeMerchant } from '../src/categorize/merchants.js';
import { createHarness, type Harness } from './helpers/harness.js';

type Row = [date: string, desc: string, cents: number];

/** A chequing export of the rows, oldest first, with a running balance. */
async function ingest(h: Harness, rows: Row[], name = 'td-chequing.csv'): Promise<void> {
  let bal = 5000000;
  const money = (c: number): string => (Math.abs(c) / 100).toFixed(2);
  const lines = [...rows]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([d, desc, c]) => {
      bal += c;
      return `${d.slice(5, 7)}/${d.slice(8)}/${d.slice(0, 4)},${desc},${c < 0 ? money(c) : ''},${c > 0 ? money(c) : ''},${money(bal)}`;
    });
  await h.call('ingest_statement', { path: h.putStatement(name, lines.join('\n') + '\n'), bank: 'TD', format: 'chequing_csv' });
}
const months = (n: number, day: string, desc: (i: number) => string, cents: number): Row[] =>
  Array.from({ length: n }, (_, i) => [`2026-${String(i + 1).padStart(2, '0')}-${day}`, desc(i), cents]);
const range = { from: '2026-01-01', to: '2026-12-31' };

describe('hidden health sub-categories', () => {
  it('come back as one Health row, not one unexplained row each', async () => {
    const h = await createHarness();
    await ingest(h, [['2026-03-02', 'REXALL #1234', -1000], ['2026-03-03', 'SPECSAVERS', -2000], ['2026-04-03', 'REXALL #1234', -4000]]);
    const s = (await h.call('get_spending_summary', { ...range, group_by: 'category' })) as { rows: unknown[] };
    expect(s.rows).toEqual([expect.objectContaining({ category: 'Health', total_cents: -7000, txn_count: 3 })]);
    const m = (await h.call('get_spending_summary', { ...range, group_by: 'month_category' })) as { rows: unknown[] };
    expect(m.rows).toEqual([
      expect.objectContaining({ month: '2026-03', category: 'Health', total_cents: -3000 }),
      expect.objectContaining({ month: '2026-04', category: 'Health', total_cents: -4000 }),
    ]);
  });

  it('rows filed under Health itself or a sub-category the user added count as medical; the added name is not shown', async () => {
    const h = await createHarness();
    await ingest(h, [['2026-03-02', 'REXALL #1234', -1000], ['2026-03-03', 'SAMPLE WELLNESS', -2000], ['2026-04-03', 'SAMPLE CLINIC', -4000]]);
    h.ctx.db.prepare(`INSERT INTO categories (name, parent, is_transfer, created_at) SELECT 'Sample Therapy', 'Health', 0, created_at FROM categories LIMIT 1`).run();
    h.ctx.db.prepare(`UPDATE transactions SET category = 'Health' WHERE raw_description = 'SAMPLE WELLNESS'`).run();
    h.ctx.db.prepare(`UPDATE transactions SET category = 'Sample Therapy' WHERE raw_description = 'SAMPLE CLINIC'`).run();
    const r = (await h.call('list_potential_deductions', { tax_year: 2026 })) as { potential_deductions: { key: string; total_cents: number; categories: string[] }[] };
    const medical = r.potential_deductions.find((d) => d.key === 'medical');
    expect(medical).toMatchObject({ total_cents: 7000 });
    expect(medical?.categories).toContain('Health');
    expect(medical?.categories).not.toContain('Sample Therapy');
  });
});

describe('codes that change on every payment', () => {
  it('are not part of the payee', () => {
    expect(['…0412RBC PYT   MTG', '…0988RBC PYT   MTG'].map(normalizeMerchant)).toEqual(['Rbc Pyt Mtg', 'Rbc Pyt Mtg']);
    expect(['AB123 TFR-TO C/C', 'CD456 TFR-TO C/C'].map(normalizeMerchant)).toEqual(['Tfr-to C/c', 'Tfr-to C/c']);
    expect(['SEND E-TFR ***aB1', 'SEND E-TFR ***Z9y'].map(normalizeMerchant)).toEqual(['Send E-tfr', 'Send E-tfr']);
    // Not such a code: left alone.
    expect(normalizeMerchant('AB123 SAMPLE STORE')).toBe('Ab123 Sample Store');
  });

  it('so a monthly mortgage payment is recurring and one bill', async () => {
    const h = await createHarness();
    await ingest(h, months(6, '03', (i) => `…0${String(410 + i * 7)}RBC PYT   MTG`, -150000));
    const r = (await h.call('get_recurring_charges')) as { recurring: unknown[] };
    expect(r.recurring).toEqual([expect.objectContaining({ merchant: 'Rbc Pyt Mtg', cadence: 'monthly', occurrences: 6 })]);
  });
});

describe('find_anomalies', () => {
  const reasons = async (h: Harness): Promise<string[]> =>
    ((await h.call('find_anomalies', range)) as { anomalies: { date: string; reason: string }[] }).anomalies.map((a) => `${a.date} ${a.reason}`);

  it('says nothing about an everyday purchase repeated the next day, nor two branches of a chain', async () => {
    const h = await createHarness();
    const daily = ['01', '02', '05', '08', '09', '14', '21'].map((d): Row => [`2026-05-${d}`, 'TIM HORTONS #0101', -215]);
    await ingest(h, [...daily, ['2026-06-03', 'TIM HORTONS #0202', -455], ['2026-06-03', 'TIM HORTONS #0303', -455]]);
    expect(await reasons(h)).toEqual([]);
  });

  it('still flags a monthly bill charged twice', async () => {
    const h = await createHarness();
    await ingest(h, [...months(8, '05', () => 'SAMPLE INSURER', -8000), ['2026-06-05', 'SAMPLE INSURER', -8000]]);
    expect(await reasons(h)).toEqual(['2026-06-05 possible_duplicate_charge']);
  });

  it('does not call a small purchase unusual for its category', async () => {
    const h = await createHarness();
    const coffees = Array.from({ length: 20 }, (_, i): Row => [`2026-02-${String(i + 1).padStart(2, '0')}`, `TIM HORTONS #${String(1000 + i)}`, -(200 + (i % 3))]);
    const groceries = Array.from({ length: 30 }, (_, i): Row => [`2026-04-${String(i + 1).padStart(2, '0')}`, 'LOBLAWS #12', -(5000 + i * 100)]);
    await ingest(h, [...coffees, ['2026-02-25', 'TIM HORTONS #2000', -900], ...groceries]);
    expect((await reasons(h)).filter((r) => r.includes('outlier'))).toEqual([]);
  });
});

describe('a recurring charge at its usual price', () => {
  it('is not an outlier among smaller charges in its category', async () => {
    const h = await createHarness();
    const small = Array.from({ length: 12 }, (_, i): Row => [`2026-0${String(1 + (i % 6))}-${String(8 + i)}`, `ROGERS #${String(i)}`, -(1000 + ((i * 37) % 90))]);
    await ingest(h, [...small, ...months(6, '20', () => 'HYDRO ONE', -90000), ['2026-06-25', 'ALECTRA', -90000]]);
    const r = (await h.call('find_anomalies', range)) as { anomalies: { merchant: string; reason: string }[] };
    expect(r.anomalies.filter((a) => a.reason === 'amount_outlier_for_category').map((a) => a.merchant)).toEqual(['Alectra']);
  });
});

describe('a charge that has ended', () => {
  it('has no yearly cost', async () => {
    const h = await createHarness();
    await ingest(h, [...months(3, '10', () => 'SAMPLE INSTALMENT', -50000), ...months(10, '12', () => 'SAMPLE GYM', -4000)]);
    const r = (await h.call('get_recurring_charges')) as { recurring: { merchant: string }[] };
    expect(r.recurring.find((x) => x.merchant === 'Sample Instalment')).toMatchObject({ appears_active: false, annualized_cost_cents: null, annualized_cost_display: null });
    expect(r.recurring.find((x) => x.merchant === 'Sample Gym')).toMatchObject({ appears_active: true, annualized_cost_cents: -48000 });
  });
});

describe('accounts_not_on_file', () => {
  type Off = { accounts_not_on_file: { kind: string; description: string | null; money_out_cents: number; txn_count: number }[] };
  const rows: Row[] = [
    ...months(3, '03', (i) => `…04${String(i + 10)}RBC PYT   MTG`, -150000),
    ...months(3, '07', () => 'LN PYMT', -20000),
    ['2026-03-09', 'AMEX BILL PYMT', -30000],
    ['2026-03-10', 'SEND E-TFR ***aB1', -5000],
    ['2026-03-11', 'LOBLAWS #12', -9000],
  ];

  it('names loans, mortgages and cards paid but not stored, and leaves out e-transfers and purchases', async () => {
    const h = await createHarness();
    await ingest(h, rows);
    h.ctx.db.prepare(`UPDATE transactions SET category = 'Credit Card Payment', is_transfer = 1 WHERE raw_description LIKE 'AMEX%'`).run();
    for (const tool of ['get_net_worth', 'get_coverage_gaps']) {
      const r = (await h.call(tool)) as Off;
      expect(r.accounts_not_on_file.map((x) => [x.kind, x.money_out_cents, x.txn_count])).toEqual([
        ['mortgage', -450000, 3],
        ['loan', -60000, 3],
        ['card_payment', -30000, 1],
      ]);
    }
  });

  it('drops the mortgage once it has an account', async () => {
    const h = await createHarness();
    await ingest(h, rows);
    h.ctx.db.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('home', 'RBC', 'mortgage', 'x')`).run();
    const r = (await h.call('get_net_worth')) as Off;
    expect(r.accounts_not_on_file.map((x) => x.kind)).not.toContain('mortgage');
  });
});

describe('a better merchant list', () => {
  const rule = (h: Harness, pattern: string, category: string): Promise<unknown> =>
    h.call('set_category_rule', { match_type: 'merchant_contains', pattern, category });

  it('does not break a rule written against the old name, nor widen one', async () => {
    const h = await createHarness();
    await rule(h, 'wm supercenter', 'Groceries');
    await rule(h, 'apple.com', 'Shopping');
    const cat = Categorizer.load(h.ctx.db);
    expect(cat.categorize('WM SUPERCENTER #1')).toMatchObject({ merchant: 'Walmart', category: 'Groceries' });
    // "Apple" in the first list too: this rule never matched it.
    expect(cat.categorize('APPLE.COM/BILL')).toMatchObject({ merchant: 'Apple', category: 'Subscriptions' });
    expect(cat.categorize('APPLE.COM/CA')).toMatchObject({ merchant: 'Apple Store', category: 'Shopping' });
  });

  it('recognizes a chain printed after the owner or street', async () => {
    const cat = Categorizer.load((await createHarness()).ctx.db);
    expect(['SAMPLE ROAD ESSO', "PAT'S NO FRILLS 12"].map((d) => cat.categorize(d).category)).toEqual(['Fuel', 'Groceries']);
  });

  it('renames what is already stored when the server next starts', async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), 'mcf-names-')), 'finance.db');
    const h = await createHarness({}, { dbPath });
    await ingest(h, [['2026-03-02', 'WM SUPERCENTER #1', -1000]]);
    h.ctx.db.prepare(`UPDATE transactions SET merchant = 'Wm Supercenter'`).run();
    h.ctx.db.prepare(`UPDATE schema_meta SET value = 'older' WHERE key = 'merchant_fingerprint'`).run();
    h.ctx.db.close();
    const again = await createHarness({}, { dbPath });
    expect(again.ctx.db.prepare(`SELECT merchant FROM transactions`).pluck().all()).toEqual(['Walmart']);
    again.ctx.db.close();
  });
});
