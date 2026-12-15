/**
 * A year of statements for several accounts is dozens of files; one call per
 * file is dozens of approvals and replies. ingest_statement takes `paths`:
 * each file goes through the same pipeline, in order, with its own result.
 * The follow-ups that decide where a file goes (bank, format, account_id,
 * replace_batch_id, allow_matching_account) stay one file at a time.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const fixture = (p: string): string => readFileSync(new URL(`./fixtures/${p}`, import.meta.url), 'utf8');
const CHEQUING = fixture('td-chequing-csv/typical.csv');
const CARD = fixture('td-credit-card-csv/typical.csv');

type Several = { counts: Record<string, number>; results: { path: string; status: string; message?: string; transactions_inserted?: number }[] };

async function withTwoFiles(): Promise<{ h: Awaited<ReturnType<typeof createHarness>>; paths: string[] }> {
  const h = await createHarness();
  const paths = [h.putStatement('inbox/td-chequing.csv', CHEQUING), h.putStatement('inbox/td-visa.csv', CARD)];
  return { h, paths };
}

describe('ingest_statement paths', () => {
  it('stores each file with its own result, the same as one call per file', async () => {
    const { h, paths } = await withTwoFiles();
    const r = (await h.call('ingest_statement', { paths })) as Several;
    expect(r.counts).toEqual({ ok: 2 });
    expect(r.results.map((x) => [x.path, x.status])).toEqual([[paths[0], 'ok'], [paths[1], 'ok']]);

    const one = await createHarness();
    const single = [];
    for (const [name, csv] of [['inbox/td-chequing.csv', CHEQUING], ['inbox/td-visa.csv', CARD]] as const) {
      single.push(await one.call('ingest_statement', { path: one.putStatement(name, csv) }));
    }
    const strip = (x: object): object => Object.fromEntries(Object.entries(x).filter(([k]) => k !== 'path'));
    expect(r.results.map(strip)).toEqual(single);
    expect(await h.call('get_spending_summary', { group_by: 'account' })).toEqual(await one.call('get_spending_summary', { group_by: 'account' }));
  });

  it('a second call stores nothing again', async () => {
    const { h, paths } = await withTwoFiles();
    await h.call('ingest_statement', { paths });
    const again = (await h.call('ingest_statement', { paths: [...paths, paths[0]] })) as Several;
    expect(again.counts).toEqual({ already_ingested: 3 });
  });

  it('a file that cannot be read is its own error and the others are stored', async () => {
    const { h, paths } = await withTwoFiles();
    const r = (await h.call('ingest_statement', { paths: [paths[0], 'statements/inbox/gone.csv', '../outside.csv', paths[1]] })) as Several;
    expect(r.counts).toEqual({ ok: 2, error: 2 });
    expect(r.results.map((x) => x.status)).toEqual(['ok', 'error', 'error', 'ok']);
    expect(r.results[1]?.message).toBeTruthy();
    expect(r.results[2]?.message).toMatch(/statements/);
  });

  it('refuses the one-file follow-ups, both inputs, and neither', async () => {
    const { h, paths } = await withTwoFiles();
    expect(await h.callError('ingest_statement', { paths, bank: 'TD' })).toMatch(/bank apply to one file: pass that file as path/);
    expect(await h.callError('ingest_statement', { paths, replace_batch_id: 'b_1', allow_matching_account: true })).toMatch(/replace_batch_id, allow_matching_account apply to one file/);
    expect(await h.callError('ingest_statement', { paths, path: paths[0] })).toMatch(/not both/);
    expect(await h.callError('ingest_statement', {})).toMatch(/pass path \(one file\) or paths/);
    expect(await h.callError('ingest_statement', { paths: [] })).toBeTruthy();
    expect(await h.callError('ingest_statement', { paths: Array.from({ length: 26 }, () => paths[0]) })).toBeTruthy();
    expect(((await h.call('list_accounts')) as { accounts: unknown[] }).accounts).toEqual([]);
  });
});
