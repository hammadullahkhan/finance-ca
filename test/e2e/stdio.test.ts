/**
 * End-to-end: the built server (dist/index.js) as a separate process over real
 * stdio, as Claude Desktop runs it. Synthetic data only. It checks what the
 * in-memory harness cannot: the bin entry starts, the rules data is copied into
 * dist, the database persists in <home>/data across restarts, and nothing but
 * JSON-RPC is written to stdout.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const FIX = join(ROOT, 'test', 'fixtures', 'td-chequing-csv', 'typical.csv');

let home = '';
const open: Client[] = [];

async function start(): Promise<{ client: Client; stderr: () => string; call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>> }> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [ENTRY, '--home', home], stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b: Buffer) => (err += b.toString()));
  const client = new Client({ name: 'e2e', version: '0' });
  await client.connect(transport);
  open.push(client);
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content as { text: string }[])[0]?.text ?? '';
    if (res.isError === true) throw new Error(`${name}: ${text}`);
    return JSON.parse(text) as Record<string, unknown>;
  };
  return { client, stderr: () => err, call };
}

beforeAll(() => {
  if (!existsSync(ENTRY)) throw new Error('dist/index.js missing: run `npm run test:e2e`, which builds first');
});

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

describe('built server over stdio', () => {
  it('ingests, answers, and keeps its data across a restart', async () => {
    home = mkdtempSync(join(tmpdir(), 'mcf-e2e-'));
    mkdirSync(join(home, 'statements'), { recursive: true });
    copyFileSync(FIX, join(home, 'statements', 'td-chequing-2026-11.csv'));

    const a = await start();
    const { tools } = await a.client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(24);
    expect(a.stderr()).toMatch(/mcp-canadian-finance ready/);

    const ing = await a.call('ingest_statement', { path: 'statements/td-chequing-2026-11.csv' });
    expect(ing).toMatchObject({ balance_reconciles: true });
    // Same totals as the in-process Phase 1 exit test (test/query-tools.test.ts).
    const nov = await a.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'month' });
    expect(nov['grand_total_cents']).toBe(-69985);

    // Rules data reached dist/: both years answer, with figures from their own files.
    const t26 = await a.call('estimate_tax', { tax_year: 2026, province: 'ON', employment_income_cents: 10000000 });
    const t27 = await a.call('estimate_tax', { tax_year: 2027, province: 'ON', employment_income_cents: 10000000 });
    expect([t26['rules_data_status'], t26['total_tax_cents']]).toEqual(['verified', 2131043]);
    expect([t27['rules_data_status'], t27['total_tax_cents']]).toEqual(['verified', 2104974]);
    const t30 = await a.call('estimate_tax', { tax_year: 2030, province: 'ON', employment_income_cents: 10000000 });
    expect(t30['rules_data_status']).toBe('missing');
    await a.client.close();

    // Second process, same home: data persisted, re-ingest is a no-op.
    expect(existsSync(join(home, 'data', 'finance.db'))).toBe(true);
    const b = await start();
    const again = await b.call('ingest_statement', { path: 'statements/td-chequing-2026-11.csv' });
    expect(again).toMatchObject({ status: 'already_ingested', batch_id: ing['batch_id'] });
    const nov2 = await b.call('get_spending_summary', { from: '2026-11-01', to: '2026-11-30', group_by: 'month' });
    expect(nov2['grand_total_cents']).toBe(-69985);
  });

  it('stays connected when it cannot start, says why, and recovers without a restart', async () => {
    home = mkdtempSync(join(tmpdir(), 'mcf-e2e-bad-'));
    mkdirSync(join(home, 'config'));
    const settings = join(home, 'config', 'settings.json');
    writeFileSync(settings, '{ "province": ');
    const s = await start();
    expect((await s.client.listTools()).tools.length).toBeGreaterThanOrEqual(24);
    await expect(s.call('list_accounts')).rejects.toThrow(/cannot use its data: .*settings\.json is not valid JSON/);
    expect(s.stderr()).toMatch(/^mcp-canadian-finance: .*settings\.json is not valid JSON/);
    writeFileSync(settings, '{ "province": "ON" }');
    expect(await s.call('list_accounts')).toEqual({ accounts: [], nothing_stored: expect.stringMatching(/list_pending_statements/) });
    expect(s.stderr()).toMatch(/mcp-canadian-finance ready/);
  });

  it('ends with an error code when the client leaves before it could start', () => {
    home = mkdtempSync(join(tmpdir(), 'mcf-e2e-bad-'));
    mkdirSync(join(home, 'config'));
    writeFileSync(join(home, 'config', 'settings.json'), '{');
    const run = spawnSync(process.execPath, [ENTRY, '--home', home], { input: '', encoding: 'utf8', timeout: 20_000 });
    expect([run.status, run.stdout]).toEqual([1, '']);
    expect(run.stderr).toMatch(/not valid JSON/);
  });
});
