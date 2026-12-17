/**
 * Removing a statement or an account leaves the database as if it had never
 * been added, and neither removing nor replacing a statement loses a
 * transaction that another stored file also holds.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const F = join(import.meta.dirname, 'fixtures');
const TABLES = ['accounts', 'transactions', 'balances', 'recurring_charges', 'recurring_members', 'ingest_batches', 'account_facts', 'resp_beneficiaries'];

function state(h: Harness, skipAccounts = false): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of TABLES) {
    if (skipAccounts && t === 'accounts') continue;
    out[t] = (h.ctx.db.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[])
      .map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !k.endsWith('_at') && k !== 'source_path'))))
      .sort();
  }
  return out;
}

const ingest = async (h: Harness, name: string, csv: string | Buffer, more: Record<string, unknown> = {}): Promise<string> => {
  const r = (await h.call('ingest_statement', { path: h.putStatement(`inbox/${name}`, csv), bank: 'TD', format: 'chequing_csv', ...more })) as { status: string; batch_id: string };
  expect(r.status, name).toBe('ok');
  return r.batch_id;
};

const JAN = '01/02/2026,PAYROLL,,100.00,100.00\n01/09/2026,SHOP A,10.00,,90.00\n';
const FEB = '02/02/2026,PAYROLL,,100.00,190.00\n02/20/2026,SHOP B,20.00,,170.00\n';
const MAR = '03/02/2026,PAYROLL,,100.00,270.00\n03/20/2026,SHOP C,20.00,,250.00\n';
const APR = '04/01/2026,SHOP D,30.00,,220.00\n04/09/2026,SHOP E,5.00,,215.00\n';

const spent = (h: Harness): string[] => (h.ctx.db.prepare(`SELECT raw_description FROM transactions ORDER BY txn_date`).pluck().all() as string[]);

describe('a transaction two stored files hold survives losing one of them', () => {
  it('replacing the earlier file keeps the shared rows', async () => {
    const h = await createHarness();
    const first = await ingest(h, 'a.csv', JAN + FEB);
    await ingest(h, 'b.csv', FEB + MAR);
    await ingest(h, 'a2.csv', JAN.replace('SHOP A', 'SHOP A FIXED') + FEB, { replace_batch_id: first });
    expect(spent(h)).toEqual(['PAYROLL', 'SHOP A FIXED', 'PAYROLL', 'SHOP B', 'PAYROLL', 'SHOP C']);
  });

  it('replacing it with a shorter file keeps them too', async () => {
    const h = await createHarness();
    const first = await ingest(h, 'a.csv', JAN + FEB);
    await ingest(h, 'b.csv', FEB + MAR);
    await ingest(h, 'a2.csv', JAN.replace('SHOP A', 'SHOP A FIXED'), { replace_batch_id: first });
    expect(spent(h)).toEqual(['PAYROLL', 'SHOP A FIXED', 'PAYROLL', 'SHOP B', 'PAYROLL', 'SHOP C']);
  });

  it('a replacement brings back every row only the replaced file held', async () => {
    const h = await createHarness();
    // Cut in the middle of a day holding the same purchase twice: the second one is in the second file only.
    const twice = '02/20/2026,SHOP B,20.00,,150.00\n';
    await ingest(h, 'a.csv', JAN + FEB);
    const second = await ingest(h, 'b.csv', twice + '03/02/2026,PAYROLL,,100.00,250.00\n');
    const before = spent(h);
    expect(before.filter((d) => d === 'SHOP B')).toHaveLength(2);
    const r = (await h.call('ingest_statement', { path: h.putStatement('inbox/c.csv', JAN + FEB + twice), bank: 'TD', format: 'chequing_csv', replace_batch_id: second })) as { status: string };
    if (r.status !== 'ok') expect(spent(h)).toEqual(before);
    expect(spent(h).filter((d) => d === 'SHOP B')).toHaveLength(2);
  });

  const files: [string, string][] = [
    ['a.csv', JAN + FEB],
    ['b.csv', FEB + MAR],
    ['c.csv', MAR + APR],
    ['d.csv', FEB + MAR + APR],
  ];
  const orders = [
    [0, 1, 2],
    [2, 1, 0],
    [0, 3, 1],
    [3, 0, 2],
    [1, 2, 0, 3],
    [0, 1, 2, 3],
  ];
  it.each(orders.flatMap((order) => order.map((gone) => [order.join(''), gone] as const)))('files %s without file %i equal never having had it', async (order, gone) => {
    const all = await createHarness();
    const rest = await createHarness();
    let target = '';
    for (const i of [...order].map(Number)) {
      const [name, csv] = files[i] ?? ['', ''];
      const id = await ingest(all, name, csv);
      if (i === gone) target = id;
      else await ingest(rest, name, csv);
    }
    await all.call('remove_stored_data', { batch_id: target, dry_run: false });
    const got = state(all);
    const want = state(rest);
    // Which of two files holding the same row or balance it is stored under depends on the order they came in.
    const loose = (s: Record<string, string[]>): unknown => ({
      transactions: (s['transactions'] ?? []).map((r) => r.replace(/"batch_id":"[^"]*"/, '')).sort(),
      balances: (s['balances'] ?? []).map((r) => r.replace(/"batch_id":"[^"]*"/, '')).sort(),
      recurring: s['recurring_charges'],
      batches: s['ingest_batches']?.length,
    });
    expect(loose(got)).toEqual(loose(want));
    // No row or balance is left pointing at the removed file, and counts match what is stored.
    expect(all.ctx.db.prepare(`SELECT COUNT(*) FROM transactions WHERE batch_id = ?`).pluck().get(target)).toBe(0);
    expect(all.ctx.db.prepare(`SELECT COUNT(*) FROM ingest_batches b WHERE rows_inserted != (SELECT COUNT(*) FROM transactions t WHERE t.batch_id = b.batch_id)`).pluck().get()).toBe(0);
  });
});

describe('remove_stored_data', () => {
  it('previews by default and changes nothing', async () => {
    const h = await createHarness();
    const id = await ingest(h, 'a.csv', JAN + FEB);
    await ingest(h, 'b.csv', FEB + MAR);
    const before = state(h);
    const r = await h.call('remove_stored_data', { batch_id: id });
    expect(r).toMatchObject({ dry_run: true, removed: false, account_id: 'td-chequing', transactions_removed: 2, transactions_kept: 2, account_removed: false });
    expect(state(h)).toEqual(before);
  });

  it('a statement from the wrong account, among others, leaves no trace: its transfer partner is unpaired', async () => {
    const card = readFileSync(join(F, 'td-credit-card-csv/typical.csv'));
    const chequing = readFileSync(join(F, 'td-chequing-csv/typical.csv'));
    const h = await createHarness();
    await ingest(h, 'chq.csv', chequing);
    const want = state(h);
    const id = await ingest(h, 'visa.csv', card, { format: 'credit_card_csv' });
    const r = (await h.call('remove_stored_data', { batch_id: id, dry_run: false })) as { removed: boolean };
    expect(r.removed).toBe(true);
    const got = state(h);
    expect(got['transactions']).toEqual(want['transactions']);
    expect(got['recurring_charges']).toEqual(want['recurring_charges']);
    // The file is untouched, pending again, and can be put back.
    const pending = (await h.call('list_pending_statements')) as { pending: { path: string }[] };
    expect(pending.pending.map((p) => p.path)).toEqual(['inbox/visa.csv']);
    expect(await ingest(h, 'visa.csv', card, { format: 'credit_card_csv' })).toBe(id);
  });

  it('an account goes with its statements, balances, facts and beneficiaries', async () => {
    const h = await createHarness();
    await ingest(h, 'a.csv', JAN);
    const want = state(h);
    await ingest(h, 'other.csv', APR, { account_id: 'not-mine' });
    await h.call('upsert_account_facts', { account_id: 'not-mine', nickname: 'x', facts: { balance_cents: 500, opened_date: '2020-01-01' } });
    await h.call('upsert_account_facts', { account_id: 'resp1', create_account: { institution: 'TD', kind: 'resp' }, beneficiaries: [{ label: 'A', birth_year: 2020 }] });
    const preview = await h.call('remove_stored_data', { account_id: 'not-mine' });
    expect(preview).toMatchObject({ removed: false, transactions_removed: 2, stated_balances_removed: 1, facts_removed: ['balance_cents', 'opened_date'], account_removed: true });
    await h.call('remove_stored_data', { account_id: 'not-mine', dry_run: false });
    expect(await h.call('remove_stored_data', { account_id: 'resp1', dry_run: false })).toMatchObject({ beneficiaries_removed: 1 });
    expect(state(h)).toEqual(want);
  });

  it('wants exactly one target, and one that exists', async () => {
    const h = await createHarness();
    expect(await h.callError('remove_stored_data', {})).toBe('give exactly one of batch_id, account_id and document_id');
    expect(await h.callError('remove_stored_data', { batch_id: 'b', account_id: 'a' })).toBe('give exactly one of batch_id, account_id and document_id');
    expect(await h.callError('remove_stored_data', { batch_id: 'b_nope', dry_run: false })).toMatch(/^no batch b_nope/);
    expect(await h.callError('remove_stored_data', { account_id: 'nope', dry_run: false })).toMatch(/^unknown account nope/);
  });

  it('list_accounts names the batch of every file when asked', async () => {
    const h = await createHarness();
    const id = await ingest(h, 'a.csv', JAN);
    const r = (await h.call('list_accounts', { include_statements: true })) as { accounts: { statements: unknown[] }[] };
    expect(r.accounts[0]?.statements).toEqual([
      { batch_id: id, source_path: 'inbox/a.csv', period: { from: '2026-01-02', to: '2026-01-09' }, transactions: 2, rows_failed: 0, balance_reconciles: true },
    ]);
    expect(((await h.call('list_accounts')) as { accounts: object[] }).accounts[0]).not.toHaveProperty('statements');
  });
});
