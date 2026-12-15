/**
 * Stateful fuzz: seeded random sequences of tool calls — ingests (fixtures,
 * malformed files, overlapping slices, replacements, removals), category rules
 * (including a sensitive category and a pathological pattern),
 * recategorize, facts — with invariants checked after every step:
 *   1. nothing is logged to stderr (no internal error);
 *   2. spending, cash flow and the individual rows agree;
 *   3. no health merchant appears in any read tool's default output;
 *   4. no transaction is stored twice (natural key per account);
 *   5. the TD chequing rows are exactly those of the files still stored: none
 *      lost with a replaced or removed file that shared them, none left over.
 * A failure names the seed and step, so it can be replayed. FUZZ_LOG=<file>
 * appends each seed's steps, to see what a run exercised.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHarness, type Harness } from './helpers/harness.js';

const F = join(import.meta.dirname, 'fixtures');
const SECRET = /REXALL/i;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Which lines of the TD history each file written so far holds, by its stored path. */
const slices = new Map<string, [number, number]>();

/** TD chequing history with a monthly pharmacy charge; sliced to make overlapping exports. */
function tdLines(): string[] {
  const out: string[] = [];
  let bal = 100000;
  const add = (d: string, desc: string, cents: number): void => {
    bal += cents;
    const f = (c: number): string => (Math.abs(c) / 100).toFixed(2);
    out.push(`${d},${desc},${cents < 0 ? f(cents) : ''},${cents > 0 ? f(cents) : ''},${f(bal)}`);
  };
  for (let m = 1; m <= 6; m++) {
    const mm = String(m).padStart(2, '0');
    add(`${mm}/01/2026`, 'PAYROLL SAMPLE EMPLOYER', 250000);
    add(`${mm}/04/2026`, 'REXALL #1234 TORONTO ON', -4250);
    add(`${mm}/09/2026`, 'SAMPLE COFFEE CO', -450);
    add(`${mm}/09/2026`, 'SAMPLE COFFEE CO', -450);
    add(`${mm}/15/2026`, 'TD VISA PAYMENT', -30000);
    add(`${mm}/20/2026`, 'FAKE GROCER #12 TORONTO ON', -9000 - m);
  }
  return out;
}

const FILES: (() => [string, string | Buffer, Record<string, unknown>])[] = [
  () => ['td-visa.csv', readFileSync(join(F, 'td-credit-card-csv', 'typical.csv')), {}],
  () => ['rbc-chequing.csv', readFileSync(join(F, 'bank-csv', 'rbc', 'chequing.csv')), {}],
  () => ['bmo-mastercard.csv', readFileSync(join(F, 'bank-csv', 'bmo', 'mastercard.csv')), {}],
  () => ['tangerine.csv', readFileSync(join(F, 'bank-csv', 'tangerine', 'chequing.csv')), {}],
  () => ['other.ofx', readFileSync(join(F, 'ofx', 'typical-chequing.ofx')), {}],
  () => ['cibc-bad.csv', readFileSync(join(F, 'bank-csv', 'cibc', 'malformed.csv')), { bank: 'CIBC', format: 'chequing_csv' }],
];

const RULES: [string, string, string][] = [
  ['merchant_contains', 'COFFEE', 'Dining'],
  ['merchant_contains', 'GROCER', 'Groceries'],
  ['description_regex', 'REXALL', 'Pharmacy'],
  ['description_regex', 'VISA PAYMENT', 'Credit Card Payment'],
  ['description_regex', '^(a+)+$', 'Shopping'],
  ['merchant_exact', 'SAMPLE EMPLOYER', 'Payroll'],
];

type Step = (h: Harness, r: () => number) => Promise<string>;

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)] as T;
}

const steps: Step[] = [
  async (h, r) => {
    const [name, bytes, extra] = pick(r, FILES)();
    const res = (await h.call('ingest_statement', { path: h.putStatement(name, bytes), ...extra })) as { status: string };
    return `ingest ${name}: ${res.status}`;
  },
  async (h, r) => {
    // An overlapping slice of the TD history: date-range exports, deduplicated by natural key.
    const lines = tdLines();
    const a = Math.floor(r() * (lines.length - 6));
    const b = a + 6 + Math.floor(r() * (lines.length - a - 6));
    const name = `td-${a}-${b}.csv`;
    slices.set(`statements/${name}`, [a, b]);
    const res = (await h.call('ingest_statement', { path: h.putStatement(name, lines.slice(a, b).join('\n') + '\n'), bank: 'TD', format: 'chequing_csv' })) as { status: string };
    return `ingest ${name}: ${res.status}`;
  },
  async (h, r) => {
    const batches = h.ctx.db.prepare(`SELECT batch_id, source_path FROM ingest_batches WHERE source_path LIKE '%td-%-%' ORDER BY batch_id`).all() as { batch_id: string; source_path: string }[];
    if (batches.length === 0) return 'replace: nothing to replace';
    const victim = pick(r, batches);
    const lines = tdLines();
    const name = `td-replacement-${Math.floor(r() * 1e6)}.csv`;
    const end = 6 + Math.floor(r() * (lines.length - 6)); // a different download each time, so not already_ingested
    slices.set(`statements/${name}`, [0, end]);
    const res = (await h.call('ingest_statement', { path: h.putStatement(name, lines.slice(0, end).join('\n') + '\n'), bank: 'TD', format: 'chequing_csv', replace_batch_id: victim.batch_id }).catch((e: unknown) => ({ status: `refused (${String(e).slice(0, 60)})` }))) as { status: string };
    return `replace ${victim.batch_id}: ${res.status}`;
  },
  async (h, r) => {
    const batches = h.ctx.db.prepare(`SELECT batch_id FROM ingest_batches ORDER BY batch_id`).pluck().all() as string[];
    if (batches.length === 0) return 'remove: nothing to remove';
    const victim = pick(r, batches);
    await h.call('remove_stored_data', { batch_id: victim, dry_run: r() < 0.2 });
    return `remove ${victim}`;
  },
  async (h, r) => {
    const [match_type, pattern, category] = pick(r, RULES);
    await h.call('set_category_rule', { match_type, pattern, category, apply_to_existing: r() < 0.7 });
    return `rule ${pattern} -> ${category}`;
  },
  async (h) => {
    await h.call('recategorize', {});
    return 'recategorize';
  },
  async (h, r) => {
    const accounts = ((await h.call('list_accounts')) as { accounts: { account_id: string }[] }).accounts;
    if (accounts.length === 0) return 'facts: no account';
    const a = pick(r, accounts);
    await h.call('upsert_account_facts', { account_id: a.account_id, facts: { balance_cents: Math.floor(r() * 1e6) }, as_of_date: '2026-06-30' }).catch(() => undefined);
    return `facts ${a.account_id}`;
  },
];

/**
 * Several files and several rules in one call. Kept apart from `steps` so the seeds above still take the same steps
 * (115, 337 and 429 reproduce a bug); the seeds below draw from both lists.
 */
const batchSteps: Step[] = [
  async (h, r) => {
    const paths: string[] = [];
    for (let k = 2 + Math.floor(r() * 3); k > 0; k--) {
      if (r() < 0.5) {
        const [name, bytes, extra] = pick(r, FILES)();
        if (Object.keys(extra).length > 0) continue; // needs bank and format: one file at a time
        paths.push(h.putStatement(name, bytes));
      } else {
        const lines = tdLines();
        const a = Math.floor(r() * (lines.length - 6));
        const b = a + 6 + Math.floor(r() * (lines.length - a - 6));
        const name = `inbox/td-${a}-${b}.csv`;
        slices.set(`statements/${name}`, [a, b]);
        paths.push(h.putStatement(name, lines.slice(a, b).join('\n') + '\n'));
      }
    }
    if (paths.length === 0) return 'ingest several: none picked';
    const res = (await h.call('ingest_statement', { paths })) as { counts: Record<string, number> };
    return `ingest several ${paths.join(' ')}: ${JSON.stringify(res.counts)}`;
  },
  async (h, r) => {
    const chosen = RULES.filter(() => r() < 0.5);
    if (chosen.length === 0) return 'rules: none picked';
    await h.call('set_category_rule', { rules: chosen.map(([match_type, pattern, category]) => ({ match_type, pattern, category })), apply_to_existing: r() < 0.7 });
    return `rules ${chosen.map(([, p, c]) => `${p} -> ${c}`).join(', ')}`;
  },
];

async function checkInvariants(h: Harness): Promise<string[]> {
  const problems: string[] = [];
  const range = { from: '2026-01-01', to: '2026-12-31' };
  const spend = (await h.call('get_spending_summary', { ...range, group_by: 'category', direction: 'both', include_transfers: true })) as { grand_total_cents: number };
  const cash = (await h.call('get_cash_flow', { ...range, include_transfers: true })) as { total: { net_cents: number } };
  const rows = (await h.call('query_transactions', { ...range, limit: 1000, include_sensitive_detail: true })) as { transactions: { amount_cents: number }[]; truncated: boolean };
  const sum = rows.transactions.reduce((s, t) => s + t.amount_cents, 0);
  if (rows.truncated) problems.push('more than 1000 rows; invariant 2 not checkable');
  if (spend.grand_total_cents !== cash.total.net_cents || cash.total.net_cents !== sum) problems.push(`totals disagree: spending ${spend.grand_total_cents}, cash ${cash.total.net_cents}, rows ${sum}`);

  for (const [tool, args] of [
    ['query_transactions', { ...range, limit: 1000 }],
    ['get_spending_summary', { ...range, group_by: 'merchant' }],
    ['get_recurring_charges', {}],
    ['find_anomalies', range],
    ['get_uncategorized', {}],
    ['get_bills', {}],
  ] as const) {
    const text = JSON.stringify(await h.call(tool, args));
    if (SECRET.test(text)) problems.push(`${tool} shows a health merchant`);
  }
  for (const { batch_id } of h.ctx.db.prepare('SELECT batch_id FROM ingest_batches').all() as { batch_id: string }[]) {
    if (SECRET.test(JSON.stringify(await h.call('get_ingest_report', { batch_id })))) problems.push(`get_ingest_report ${batch_id} shows a health merchant`);
  }
  const dup = h.ctx.db.prepare('SELECT COUNT(*) AS n FROM (SELECT account_id, natural_key FROM transactions GROUP BY 1, 2 HAVING COUNT(*) > 1)').get() as { n: number };
  if (dup.n > 0) problems.push(`${dup.n} natural keys stored twice`);

  const held = new Set<number>();
  for (const path of h.ctx.db.prepare(`SELECT source_path FROM ingest_batches WHERE account_id = 'td-chequing'`).pluck().all() as string[]) {
    const [a, b] = slices.get(path) ?? [0, 0];
    for (let i = a; i < b; i++) held.add(i);
  }
  const want = [...held].sort((x, y) => x - y).map((i) => {
    const [d = '', desc = '', out = '', into = ''] = (tdLines()[i] ?? '').split(',');
    return `2026-${d.slice(0, 2)}-${d.slice(3, 5)}|${desc}|${out ? -Math.round(Number(out) * 100) : Math.round(Number(into) * 100)}`;
  });
  const got = h.ctx.db.prepare(`SELECT txn_date || '|' || raw_description || '|' || amount_cents FROM transactions WHERE account_id = 'td-chequing'`).pluck().all() as string[];
  if (JSON.stringify(got.sort()) !== JSON.stringify(want.sort())) problems.push(`stored TD rows differ from the stored files' rows: ${got.length} stored, ${want.length} in the files`);
  const miscounted = h.ctx.db.prepare(`SELECT COUNT(*) FROM ingest_batches b WHERE rows_inserted != (SELECT COUNT(*) FROM transactions t WHERE t.batch_id = b.batch_id)`).pluck().get() as number;
  if (miscounted > 0) problems.push(`${miscounted} batches count rows they do not hold`);
  return problems;
}

describe('stateful fuzz', () => {
  afterEach(() => vi.restoreAllMocks());

  // 115, 337 and 429 each once lost one of two identical same-day purchases (doc 02 "Back-to-back exports").
  for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 115, 337, 429]) {
    it(`seed ${seed}: 40 random steps keep every invariant`, { timeout: 60_000 }, async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const h = await createHarness();
      const r = rng(seed);
      const log: string[] = [];
      for (let i = 0; i < 40; i++) {
        log.push(await pick(r, steps)(h, r));
        const problems = await checkInvariants(h);
        if (logged.mock.calls.length > 0) problems.push(`stderr: ${String(logged.mock.calls[0]?.[0]).slice(0, 200)}`);
        expect(problems, `seed ${seed} step ${i}; steps so far:\n${log.join('\n')}`).toEqual([]);
      }
      if (process.env['FUZZ_LOG']) (await import('node:fs')).appendFileSync(process.env['FUZZ_LOG'], `seed ${seed}\n${log.join('\n')}\n`);
    });
  }

  for (const seed of [21, 22, 23, 24, 25, 26]) {
    it(`seed ${seed}: 40 random steps with several files and rules per call keep every invariant`, { timeout: 60_000 }, async () => {
      const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const h = await createHarness();
      const r = rng(seed);
      const log: string[] = [];
      for (let i = 0; i < 40; i++) {
        log.push(await pick(r, [...steps, ...batchSteps, ...batchSteps])(h, r));
        const problems = await checkInvariants(h);
        if (logged.mock.calls.length > 0) problems.push(`stderr: ${String(logged.mock.calls[0]?.[0]).slice(0, 200)}`);
        expect(problems, `seed ${seed} step ${i}; steps so far:\n${log.join('\n')}`).toEqual([]);
      }
      if (process.env['FUZZ_LOG']) (await import('node:fs')).appendFileSync(process.env['FUZZ_LOG'], `seed ${seed}\n${log.join('\n')}\n`);
    });
  }
});
