/**
 * What the client sees when the server cannot open the user's data, and when
 * another copy upgrades the database under a running one. Both came up when
 * the extension was installed beside a settings-file entry (2026-12-14).
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { ConfigError } from '../src/config.js';
import type { AppContext } from '../src/server/context.js';
import { createServer } from '../src/server/register.js';
import { startProblem } from '../src/server/start-problem.js';
import { LATEST_SCHEMA_VERSION } from '../src/store/db.js';

const opened: AppContext[] = [];
afterEach(() => {
  for (const c of opened.splice(0)) c.db.close();
  vi.restoreAllMocks();
});

function open(home: string): AppContext {
  const ctx = createApp(home, { clock: () => '2026-12-10T00:00:00.000Z' });
  opened.push(ctx);
  return ctx;
}

async function connect(app: AppContext | (() => AppContext)): Promise<{ client: Client; ask: (name: string, args?: Record<string, unknown>) => Promise<{ error: boolean; text: string }> }> {
  const client = new Client({ name: 't', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer(app).connect(b), client.connect(a)]);
  return {
    client,
    ask: async (name, args = {}) => {
      const res = await client.callTool({ name, arguments: args });
      return { error: res.isError === true, text: (res.content as { text: string }[])[0]?.text ?? '' };
    },
  };
}

const newHome = (): string => mkdtempSync(join(tmpdir(), 'mcf-start-'));

describe('a server that cannot open its data', () => {
  it('lists its tools, answers each call with the reason, and works once the settings are put right', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const home = newHome();
    mkdirSync(join(home, 'config'));
    const settings = join(home, 'config', 'settings.json');
    writeFileSync(settings, '{ "province": "Ontario" }');
    const { client, ask } = await connect(() => open(home));

    expect((await client.listTools()).tools.length).toBeGreaterThan(20);
    const first = await ask('list_accounts');
    expect(first.error).toBe(true);
    expect(first.text).toMatch(/^mcp-canadian-finance cannot use its data: .*settings\.json has a problem:\n {2}- province: /);
    // A write tool too, before it looks at its arguments.
    expect((await ask('ingest_statement', { path: 'statements/a.csv' })).text).toBe(first.text);
    expect(log).not.toHaveBeenCalled(); // an expected problem, not a crash for the log

    writeFileSync(settings, '{ "province": "ON" }');
    const recovered = await ask('list_accounts');
    expect(recovered.error).toBe(false);
    expect(JSON.parse(recovered.text)).toMatchObject({ accounts: [], nothing_stored: expect.stringMatching(/list_pending_statements/) });
    await ask('list_accounts');
    expect(opened).toHaveLength(1); // opened once, then kept
  });

  it('a damaged database is reported and left alone', async () => {
    const home = newHome();
    mkdirSync(join(home, 'data'));
    const file = join(home, 'data', 'finance.db');
    writeFileSync(file, 'not a database\n'.repeat(300));
    const before = readFileSync(file);
    const { ask } = await connect(() => open(home));
    expect((await ask('list_accounts')).text).toMatch(/cannot be read as a database/);
    expect((await ask('list_accounts')).text).toMatch(/cannot be read as a database/);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('leaves the home folder name out, and leaves other errors to the crash path', () => {
    const text = startProblem(new ConfigError(`${join(homedir(), 'finance', 'settings.json')} is not valid JSON`));
    expect(text).toContain(join(process.platform === 'win32' ? '%USERPROFILE%' : '~', 'finance', 'settings.json'));
    expect(text).not.toContain(homedir());
    expect(startProblem(new Error('x'))).toBeNull();
  });
});

describe('a database upgraded by a newer copy while this one runs', () => {
  it('is neither read nor changed from then on', async () => {
    const home = newHome();
    const old = open(home);
    const { ask } = await connect(old);
    expect((await ask('list_accounts')).error).toBe(false);

    const newer = open(home).db;
    newer.prepare(`UPDATE schema_meta SET value = ? WHERE key = 'schema_version'`).run(String(LATEST_SCHEMA_VERSION + 1));

    for (const [name, args] of [
      ['list_accounts', {}],
      ['upsert_account_facts', { account_id: 'x', create_account: { institution: 'TD', kind: 'chequing' } }],
    ] as const) {
      const r = await ask(name, args);
      expect(r.error).toBe(true);
      expect(r.text).toMatch(/a newer version of mcp-canadian-finance has upgraded the database since this copy of the server started/);
    }
    expect(newer.prepare('SELECT COUNT(*) FROM accounts').pluck().get()).toBe(0);
  });
});
