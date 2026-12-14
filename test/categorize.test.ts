import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { normalizeMerchant } from '../src/categorize/merchants.js';
import { detectTransfers } from '../src/categorize/transfers.js';
import { DEFAULT_CATEGORIES } from '../src/categorize/default-categories.js';
import { DEFAULT_RULES } from '../src/categorize/default-rules.js';
import type { IngestResult } from '../src/ingest/pipeline.js';
import { createHarness, type Harness } from './helpers/harness.js';

const FIX = join(import.meta.dirname, 'fixtures');
const chequing = readFileSync(join(FIX, 'td-chequing-csv', 'typical.csv'), 'utf8');
const card = readFileSync(join(FIX, 'td-credit-card-csv', 'typical.csv'), 'utf8');
/** The same export with shop names that say nothing about what the shop sells, so no default rule knows them. */
const unnamed = chequing.replaceAll('FAKE GROCER', 'FAKE MARLOW').replaceAll('COFFEE', 'MARLOW');
type Ok = Extract<IngestResult, { status: 'ok' }>;

interface TxnRow {
  id: string;
  raw_description: string;
  merchant: string | null;
  category: string | null;
  is_transfer: number;
  transfer_pair_id: string | null;
  transfer_source: string | null;
}
const rowsOf = (h: Harness): TxnRow[] => h.ctx.db.prepare(`SELECT * FROM transactions ORDER BY txn_date, id`).all() as TxnRow[];
const byDesc = (h: Harness, d: string): TxnRow[] => rowsOf(h).filter((r) => r.raw_description === d);

describe('normalizeMerchant (doc 04 §5)', () => {
  it.each([
    ["LONGO'S #27 BRAMPTON ON", "Longo's"],
    ['SQ *THE COFFEE PLACE', 'The Coffee Place'],
    ['AMZN MKTP CA*2H4XY1', 'Amazon'],
    ['TIM HORTONS #4821 BRAMPTON ON', 'Tim Hortons'],
    ['PAYPAL *NETFLIX', 'Netflix'],
    ['NETFLIX.COM 866-579-7172 ON', 'Netflix'],
    ['UBER* EATS', 'Uber Eats'],
    ['UBER *TRIP', 'Uber'],
    ['UBER CANADA/UBEREATS', 'Uber Eats'],
    ['UBER CANADA/UBERTRIP', 'Uber'],
    ['SAMPLE BOOKSTORE TORONTO ON', 'Sample Bookstore'],
    ['SAMPLE BOOKSTORE RICHMOND HILL ON', 'Sample Bookstore'],
    ['FAKE GAS STATION #45 MARKHAM ON', 'Fake Gas Station'],
    ['METROLINX', 'Metrolinx'], // not "Metro": aliases end on a word boundary
    ['METRO #123 TORONTO ON', 'Metro'],
  ])('%j → %j', (raw, merchant) => {
    expect(normalizeMerchant(raw)).toBe(merchant);
  });
});

describe('default rules', () => {
  it('every default rule targets a category that exists', () => {
    const names = new Set(DEFAULT_CATEGORIES.map((c) => c.name));
    for (const r of DEFAULT_RULES) expect(names, r.rule_id).toContain(r.category);
  });

  it('categorize a TD chequing export on ingest', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    const cat = (d: string): (string | null)[] => byDesc(h, d).map((r) => r.category);
    expect(cat('PAYROLL SAMPLE EMPLOYER')).toEqual(['Payroll', 'Payroll']);
    expect(cat('ATM WITHDRAWAL')).toEqual(['Cash Withdrawal']);
    expect(cat('MONTHLY ACCOUNT FEE')).toEqual(['Bank Fees']);
    expect(cat('INTEREST')).toEqual(['Interest']);
    expect(byDesc(h, 'TD VISA PAYMENT')[0]).toMatchObject({ category: 'Credit Card Payment', is_transfer: 1, transfer_source: 'rule:d_kw_card_payment' });
    expect(byDesc(h, 'FAKE GROCER #12 TORONTO ON')[0]).toMatchObject({ merchant: 'Fake Grocer', category: 'Groceries' });
  });
});

describe('set_category_rule / recategorize / get_uncategorized', () => {
  it('groups uncategorized rows by merchant', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', unnamed) });
    const r = (await h.call('get_uncategorized')) as { uncategorized_transactions: number; groups: { merchant: string; txn_count: number; total_cents: number }[] };
    expect(r.uncategorized_transactions).toBe(7);
    expect(r.groups.slice(0, 2)).toEqual([
      expect.objectContaining({ merchant: 'Fake Marlow', txn_count: 2, total_cents: -19777 }),
      expect.objectContaining({ merchant: 'Sample Marlow Co', txn_count: 2, total_cents: -900 }),
    ]);
  });

  it('a user rule applies to existing rows and shows in summaries', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    const r = (await h.call('set_category_rule', { match_type: 'merchant_exact', pattern: 'Fake Grocer', category: 'Groceries' })) as {
      rule_id: string;
      transactions_affected: number;
    };
    expect(r.transactions_affected).toBe(2);
    const s = (await h.call('get_spending_summary', { group_by: 'category', categories: ['Groceries'] })) as { grand_total_cents: number };
    expect(s.grand_total_cents).toBe(-19777);
  });

  it('a user rule beats a default rule', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    await h.call('set_category_rule', { match_type: 'description_regex', pattern: '^ATM', category: 'Shopping' });
    expect(byDesc(h, 'ATM WITHDRAWAL')[0]?.category).toBe('Shopping');
  });

  it('previews of sensitive rows are redacted', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    const r = (await h.call('set_category_rule', { match_type: 'merchant_contains', pattern: 'pharmacy', category: 'Pharmacy' })) as {
      preview: { raw_description: string | null; to_category: string; redacted: boolean }[];
    };
    expect(r.preview).toEqual([expect.objectContaining({ raw_description: null, to_category: 'Health', redacted: true })]);
  });

  it('validates categories, parents and regular expressions', async () => {
    const h = await createHarness();
    expect(await h.callError('set_category_rule', { match_type: 'merchant_exact', pattern: 'X', category: 'Hobbies' })).toMatch(/does not exist/);
    expect(await h.callError('set_category_rule', { match_type: 'description_regex', pattern: '(', category: 'Shopping' })).toMatch(/invalid regular expression/);
    expect(
      await h.callError('set_category_rule', { match_type: 'merchant_exact', pattern: 'X', category: 'Hobbies', create_category: true, parent: 'Groceries' }),
    ).toMatch(/two levels/);
    await h.call('set_category_rule', { match_type: 'merchant_exact', pattern: 'X', category: 'Hobbies', create_category: true, parent: 'Discretionary' });
    const tree = (await h.call('list_categories')) as { categories: { name: string; children: { name: string }[] }[] };
    expect(tree.categories.find((c) => c.name === 'Discretionary')?.children.map((c) => c.name)).toContain('Hobbies');
  });

  it('recategorize dry_run reports without writing; dry_run false applies', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', unnamed) });
    h.ctx.db
      .prepare(`INSERT INTO category_rules (rule_id, match_type, pattern, category, priority, created_at) VALUES ('r_x', 'merchant_contains', 'SAMPLE MARLOW', 'Coffee', 100, 'x')`)
      .run();
    const dry = (await h.call('recategorize')) as { dry_run: boolean; changed_count: number };
    expect(dry).toMatchObject({ dry_run: true, changed_count: 2 });
    expect(byDesc(h, 'SAMPLE MARLOW CO').map((r) => r.category)).toEqual([null, null]);
    const wet = (await h.call('recategorize', { dry_run: false })) as { changed_count: number };
    expect(wet.changed_count).toBe(2);
    expect(byDesc(h, 'SAMPLE MARLOW CO').map((r) => r.category)).toEqual(['Coffee', 'Coffee']);
  });
});

describe('transfer detection (doc 03 "Transfers")', () => {
  it('pairs the card payment on chequing with the payment on the card', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    const r = (await h.call('ingest_statement', { path: h.putStatement('td-visa.csv', card) })) as Ok;
    expect(r.transfers_paired).toBe(1);
    const [out] = byDesc(h, 'TD VISA PAYMENT');
    const [inn] = byDesc(h, 'PAYMENT - THANK YOU');
    expect(out).toMatchObject({ is_transfer: 1, transfer_source: 'paired', transfer_pair_id: inn?.id, category: 'Credit Card Payment' });
    expect(inn).toMatchObject({ is_transfer: 1, transfer_source: 'paired', transfer_pair_id: out?.id });
  });

  it('card spending plus chequing spending is not double-counted (Phase 2 exit criterion)', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) });
    await h.call('ingest_statement', { path: h.putStatement('td-visa.csv', card) });
    const s = (await h.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'account' })) as {
      rows: { account_id: string; total_cents: number }[];
      grand_total_cents: number;
    };
    // Chequing out without the card payment: 69,985. Card purchases: 37,132. The $640.25 payment counts in neither.
    expect(s.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_id: 'td-chequing', total_cents: -69985 }),
        expect.objectContaining({ account_id: 'td-credit-card', total_cents: -37132 }),
      ]),
    );
    expect(s.grand_total_cents).toBe(-107117);
  });

  async function twoAccounts(): Promise<Harness> {
    const h = await createHarness();
    const db = h.ctx.db;
    db.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('a1','TD','chequing','x'), ('a2','RBC','chequing','x'), ('a3','TD','savings','x')`).run();
    db.prepare(
      `INSERT INTO ingest_batches (batch_id, account_id, source_path, source_sha256, parser_id, parser_version, period_source,
         balance_reconciles, rows_parsed, rows_inserted, rows_failed, ingested_at)
       VALUES ('b','a1','x','sha','p',1,'derived_from_rows',1,0,0,0,'x')`,
    ).run();
    return h;
  }
  const put = (h: Harness, id: string, account: string, date: string, cents: number, desc: string): void => {
    h.ctx.db
      .prepare(`INSERT INTO transactions (id, account_id, batch_id, txn_date, amount_cents, raw_description, natural_key) VALUES (?,?,'b',?,?,?,?)`)
      .run(id, account, date, cents, desc, id);
  };

  it('does not pair equal amounts with no transfer wording on either side', async () => {
    const h = await twoAccounts();
    put(h, 't1', 'a1', '2026-11-10', -5000, 'SAMPLE STORE');
    put(h, 't2', 'a2', '2026-11-11', 5000, 'SAMPLE REFUND');
    expect(detectTransfers(h.ctx.db)).toEqual({ paired: 0, ambiguous: 0 });
  });

  it('leaves an ambiguous match alone and counts it', async () => {
    const h = await twoAccounts();
    put(h, 't1', 'a1', '2026-11-10', -5000, 'ONLINE TRANSFER TO SAVINGS');
    put(h, 't2', 'a2', '2026-11-10', 5000, 'TRANSFER IN');
    put(h, 't3', 'a3', '2026-11-11', 5000, 'TRANSFER IN');
    expect(detectTransfers(h.ctx.db)).toEqual({ paired: 0, ambiguous: 1 });
  });

  it('respects the matching window', async () => {
    const h = await twoAccounts();
    put(h, 't1', 'a1', '2026-11-10', -5000, 'ONLINE TRANSFER');
    put(h, 't2', 'a2', '2026-11-20', 5000, 'TRANSFER IN');
    expect(detectTransfers(h.ctx.db).paired).toBe(0);
  });

  it('replacing a batch unpairs its partners and restores their rule-based state', async () => {
    const h = await createHarness();
    const cheq = (await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', chequing) })) as Ok;
    await h.call('ingest_statement', { path: h.putStatement('td-visa.csv', card) });
    // Replace chequing with an export that has no Visa payment line in it.
    const shorter = chequing.split('\n').slice(0, 5).join('\n') + '\n';
    await h.call('ingest_statement', { path: h.putStatement('td-chequing-v2.csv', shorter), replace_batch_id: cheq.batch_id });
    expect(byDesc(h, 'PAYMENT - THANK YOU')[0]).toMatchObject({
      transfer_pair_id: null,
      is_transfer: 1, // still a transfer by the default card-payment rule
      transfer_source: 'rule:d_kw_card_payment',
      category: 'Credit Card Payment',
    });
  });
});
