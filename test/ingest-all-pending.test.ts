/**
 * Years of statements are hundreds of files: 25 at a time, each with its own
 * result, is many calls and a long reply for the model to read. all_pending
 * loads everything waiting in the inbox and answers with a summary: what was
 * stored per account, the files that need a decision, and the balance breaks
 * left once all are in.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const fixture = (p: string): string => readFileSync(new URL(`./fixtures/${p}`, import.meta.url), 'utf8');
const CHEQUING = fixture('td-chequing-csv/typical.csv');
const CARD = fixture('td-credit-card-csv/typical.csv');

interface Summary {
  files_done: number;
  files_left: number;
  next_cursor: string | null;
  counts: Record<string, number>;
  accounts: { account_id: string; files: number; from: string | null; to: string | null; transactions_inserted: number }[];
  statements_not_adding_up: number;
  uncategorized_count: number;
  needs_attention: { path: string; status: string; message?: string }[];
  needs_attention_total: number;
  balance_breaks: unknown[];
}

describe('ingest_statement all_pending', () => {
  it('stores every waiting file, in folders too, and sums them up per account', async () => {
    const h = await createHarness();
    h.putStatement('inbox/2025/td-chequing.csv', CHEQUING);
    h.putStatement('inbox/2026/cards/td-visa.csv', CARD);
    const r = (await h.call('ingest_statement', { all_pending: true })) as Summary;
    expect(r.counts).toEqual({ ok: 2 });
    expect(r.files_done).toBe(2);
    expect(r.files_left).toBe(0);
    expect(r.next_cursor).toBeNull();
    expect(r.accounts).toHaveLength(2);
    for (const a of r.accounts) {
      expect(a.files).toBe(1);
      expect(a.transactions_inserted).toBeGreaterThan(0);
      expect(a.from).not.toBeNull();
      expect((a.from ?? '') <= (a.to ?? '')).toBe(true);
    }
    expect(r.needs_attention).toEqual([]);
    expect(r.balance_breaks).toEqual([]);

    // The same as loading the files one by one.
    const one = await createHarness();
    await one.call('ingest_statement', { path: one.putStatement('inbox/a.csv', CHEQUING) });
    await one.call('ingest_statement', { path: one.putStatement('inbox/b.csv', CARD) });
    expect(await h.call('get_spending_summary', { group_by: 'month' })).toEqual(await one.call('get_spending_summary', { group_by: 'month' }));
  });

  it('a second call has nothing left to do', async () => {
    const h = await createHarness();
    h.putStatement('inbox/td-chequing.csv', CHEQUING);
    await h.call('ingest_statement', { all_pending: true });
    const again = (await h.call('ingest_statement', { all_pending: true })) as Summary;
    expect(again.files_done).toBe(0);
    expect(again.counts).toEqual({});
    expect((await h.call('list_pending_statements', {})) as { pending_total: number }).toMatchObject({ pending_total: 0 });
  });

  it('lists the files that need a decision and stores the rest', async () => {
    const h = await createHarness();
    h.putStatement('inbox/a-td-chequing.csv', CHEQUING);
    h.putStatement('inbox/b-mystery.csv', 'when,what,how much\nyesterday,coffee,lots\n');
    h.putStatement('inbox/c-scan.pdf', Buffer.from('%PDF-1.4\n%%EOF\n'));
    h.putStatement('inbox/d-td-visa.csv', CARD);
    const r = (await h.call('ingest_statement', { all_pending: true })) as Summary;
    expect(r.counts['ok']).toBe(2);
    expect(r.files_done).toBe(4);
    expect(r.needs_attention.map((x) => x.path)).toEqual(['inbox/b-mystery.csv', 'inbox/c-scan.pdf']);
    expect(r.needs_attention_total).toBe(2);
    for (const x of r.needs_attention) expect(x.message).toBeTruthy();
  });

  it('goes on after the cursor', async () => {
    const h = await createHarness();
    const first = h.putStatement('inbox/a-td-chequing.csv', CHEQUING);
    h.putStatement('inbox/b-td-visa.csv', CARD);
    const r = (await h.call('ingest_statement', { all_pending: true, cursor: first })) as Summary;
    expect(r.files_done).toBe(1);
    expect(r.counts).toEqual({ ok: 1 });
    const left = (await h.call('list_pending_statements', {})) as { pending: { path: string }[] };
    expect(left.pending.map((p) => p.path)).toEqual([first]);
  });

  it('refuses one-file follow-ups and a second way of naming files', async () => {
    const h = await createHarness();
    const p = h.putStatement('inbox/td-chequing.csv', CHEQUING);
    expect(await h.callError('ingest_statement', { all_pending: true, path: p })).toMatch(/not two of them/);
    expect(await h.callError('ingest_statement', { all_pending: true, paths: [p] })).toMatch(/not two of them/);
    expect(await h.callError('ingest_statement', { all_pending: true, bank: 'TD' })).toMatch(/apply to one file/);
    expect(await h.callError('ingest_statement', { cursor: p })).toMatch(/cursor goes with all_pending/);
  });
});
