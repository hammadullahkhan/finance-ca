/**
 * The same statements ingested in a different order give the same stored
 * result: transactions with their categories, transfer pairs and recurring
 * flags, recurring charges, balances and accounts. Download order must not
 * change what the model is told.
 */
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const F = join(import.meta.dirname, 'fixtures');
// [file name, fixture path or inline content]. The last two hold a December transfer with a unique amount, so at
// least one pair must form whatever the order; the 640.25 card payments are deliberately ambiguous across banks.
const FILES: [string, string][] = [
  ['td-chequing.csv', 'td-chequing-csv/typical.csv'],
  ['td-visa.csv', 'td-credit-card-csv/typical.csv'],
  ['rbc-chequing.csv', 'bank-csv/rbc/chequing.csv'],
  ['rbc-visa.csv', 'bank-csv/rbc/visa.csv'],
  ['cibc-chequing.csv', 'bank-csv/cibc/chequing.csv'],
  ['cibc-visa.csv', 'bank-csv/cibc/visa.csv'],
  ['bmo-chequing.csv', 'bank-csv/bmo/chequing.csv'],
  ['bmo-mastercard.csv', 'bank-csv/bmo/mastercard.csv'],
  ['tangerine-chequing.csv', 'bank-csv/tangerine/chequing.csv'],
  ['other.ofx', 'ofx/typical-chequing.ofx'],
  ['cibc-chequing-dec.csv', 'inline:2026-12-05,ONLINE TRANSFER TO RBC,123.45,\n'],
  ['rbc-chequing-dec.csv', 'inline:"Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"\nChequing,00000-0000,12/6/2026,,"TRANSFER IN","",123.45,\n'],
];
const content = (rel: string): Buffer => (rel.startsWith('inline:') ? Buffer.from(rel.slice('inline:'.length)) : readFileSync(join(F, rel)));

/** Drops wall-clock and file-location fields, which differ between harnesses by design. */
const stable = (v: unknown): string => JSON.stringify(v, (k, x: unknown) => (k.endsWith('_at') || k.endsWith('path') ? undefined : x));

/**
 * Every read tool's answer, in the order the tool returns it: ties in a sort
 * must not fall back to insertion order.
 */
async function answers(h: Harness): Promise<Record<string, string[]>> {
  const range = { from: '2026-01-01', to: '2026-12-31' };
  const calls: [string, Record<string, unknown>][] = [
    ['list_accounts', {}],
    ['get_recurring_charges', {}],
    ['get_recurring_charges', { direction: 'in' }],
    ['get_cash_flow', range],
    ['get_coverage_gaps', range],
    ['find_anomalies', range],
    ['get_bills', {}],
    ['get_uncategorized', {}],
    ['list_categories', {}],
    ['get_net_worth', { as_of: '2026-12-31' }],
    ['get_net_worth', { as_of: '2026-12-31', history_from: '2026-01' }],
    ['get_registered_room', { account_type: 'tfsa', tax_year: 2026 }],
    ['get_resp_status', { tax_year: 2026 }],
    ['list_potential_deductions', { tax_year: 2026 }],
    ['list_pending_statements', {}],
    ['query_transactions', { limit: 1000 }],
    ['query_transactions', { limit: 1000, order_by: 'amount' }],
    ...['month', 'quarter', 'year', 'category', 'merchant', 'account', 'month_category', 'year_category'].map((g): [string, Record<string, unknown>] => ['get_spending_summary', { ...range, group_by: g, direction: 'both' }]),
  ];
  const accounts = ((await h.call('list_accounts')) as { accounts: { account_id: string }[] }).accounts.map((a) => a.account_id).sort();
  for (const id of accounts) calls.push(['get_balance_history', { account_id: id }]);
  const batches = (h.ctx.db.prepare('SELECT batch_id FROM ingest_batches ORDER BY batch_id').all() as { batch_id: string }[]).map((b) => b.batch_id);
  for (const id of batches) calls.push(['get_ingest_report', { batch_id: id }]);
  const out: Record<string, string[]> = {};
  for (const [tool, args] of calls) {
    // Each run has its own data folder, which only inbox_folder names.
    (out[tool] ??= []).push(stable({ ...((await h.call(tool, args)) as object), inbox_folder: null }));
  }
  return out;
}

/** Every table that holds derived state, without wall-clock columns. */
function state(h: Harness): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of ['accounts', 'transactions', 'balances', 'recurring_charges', 'recurring_members', 'ingest_batches']) {
    out[t] = (h.ctx.db.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[])
      .map((r) => JSON.stringify(Object.fromEntries(Object.entries(r).filter(([k]) => !k.endsWith('_at') && k !== 'source_path'))))
      .sort();
  }
  return out;
}

async function ingestAll(order: number[]): Promise<Record<string, string[]>> {
  const h = await createHarness({}, { clock: () => '2027-01-15T00:00:00.000Z' });
  for (const i of order) {
    const [name, rel] = FILES[i] ?? ['', ''];
    // The synthetic bank fixtures repeat each other's rows; here they stand for distinct accounts.
    const r = (await h.call('ingest_statement', { path: h.putStatement(name, content(rel)), allow_matching_account: true })) as { status: string };
    expect(r.status, name).toBe('ok');
  }
  return { ...state(h), ...(await answers(h)) };
}

async function ingestWith(files: [string, Buffer][], replace?: { name: string; first: Buffer }): Promise<Record<string, string[]>> {
  const h = await createHarness({}, { clock: () => '2027-01-15T00:00:00.000Z' });
  let replaceId: string | undefined;
  let replaced: string | undefined;
  for (const [name] of files) {
    if (replace && name === replace.name) {
      replaced = h.putStatement(`first-${name}`, replace.first);
      const r = (await h.call('ingest_statement', { path: replaced, allow_matching_account: true })) as { status: string; batch_id: string };
      expect(r.status, name).toBe('ok');
      replaceId = r.batch_id;
    }
  }
  for (const [name, bytes] of files) {
    // The synthetic bank fixtures repeat each other's rows; here they stand for distinct accounts.
    const args: Record<string, unknown> = { path: h.putStatement(name, bytes), allow_matching_account: true };
    if (replace && name === replace.name) args['replace_batch_id'] = replaceId;
    const r = (await h.call('ingest_statement', args)) as { status: string };
    expect(r.status, name).toBe('ok');
  }
  // The user deletes the download that was replaced; left in the inbox, it would be listed as not yet read.
  if (replaced !== undefined) rmSync(join(h.home, replaced));
  return { ...state(h), ...(await answers(h)) };
}

/** Names of the tables/tools whose content differs, so a failure says where before showing how. */
function same(got: Record<string, string[]>, want: Record<string, string[]>): void {
  const keys = [...new Set([...Object.keys(got), ...Object.keys(want)])];
  expect(keys.filter((k) => JSON.stringify(got[k]) !== JSON.stringify(want[k]))).toEqual([]);
}

describe('replacing a statement equals never having had the original', () => {
  it('TD chequing replaced by a corrected export, among the other banks', async () => {
    const files: [string, Buffer][] = FILES.map(([name, rel]) => [name, content(rel)]);
    const corrected = files.find(([n]) => n === 'td-chequing.csv')?.[1] ?? Buffer.from('');
    // The original as first downloaded: one description differs and the Visa payment line is missing.
    const original = Buffer.from(
      corrected
        .toString('utf8')
        .replace('FAKE GROCER #12', 'FAKE GROCER #99')
        .split(/\r?\n/)
        .filter((l) => !l.includes('TD VISA PAYMENT'))
        .join('\n'),
    );
    same(await ingestWith(files, { name: 'td-chequing.csv', first: original }), await ingestWith(files));
  });
});

describe('ingest order does not change the result', () => {
  it('forward, reverse and shuffled orders store the same thing', async () => {
    const forward = FILES.map((_, i) => i);
    const base = await ingestAll(forward);
    expect(base['transactions']?.filter((t) => t.includes('"transfer_source":"paired"'))).toHaveLength(2); // one pair: the 123.45 transfer
    for (const order of [[...forward].reverse(), [3, 11, 7, 0, 9, 5, 1, 10, 8, 2, 6, 4], [11, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]) same(await ingestAll(order), base);
  });
});
