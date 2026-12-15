import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../../src/app.js';
import type { AppContext } from '../../src/server/context.js';
import { createServer } from '../../src/server/register.js';

export interface Harness {
  ctx: AppContext;
  client: Client;
  home: string;
  /** Calls a tool and returns its parsed JSON result; throws on isError. */
  call: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
  /** Calls a tool and returns the error text; throws if it did not fail. */
  callError: (name: string, args?: Record<string, unknown>) => Promise<string>;
  /** Writes a file under <home>/inbox/ (a leading "inbox/" is the same folder) and returns its path relative to home. */
  putStatement: (relPath: string, content: string | Buffer) => string;
}

export async function createHarness(settings: Record<string, unknown> = {}, opts: { rulesDir?: string; clock?: () => string; dbPath?: string } = {}): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), 'mcf-test-'));
  mkdirSync(join(home, 'config'), { recursive: true });
  writeFileSync(join(home, 'config', 'settings.json'), JSON.stringify(settings));
  const ctx = createApp(home, { dbPath: ':memory:', clock: () => '2026-12-10T00:00:00.000Z', ...opts });

  const server = createServer(ctx);
  const client = new Client({ name: 'test', version: '0' });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);

  const raw = async (name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
    const res = await client.callTool({ name, arguments: args });
    const content = res.content as { type: string; text: string }[];
    return { text: content[0]?.text ?? '', isError: res.isError === true };
  };

  return {
    ctx,
    client,
    home,
    call: async (name, args = {}) => {
      const r = await raw(name, args);
      if (r.isError) throw new Error(`${name} failed: ${r.text}`);
      return JSON.parse(r.text) as unknown;
    },
    callError: async (name, args = {}) => {
      const r = await raw(name, args);
      if (!r.isError) throw new Error(`${name} unexpectedly succeeded: ${r.text}`);
      return r.text;
    },
    putStatement: (relPath, content) => {
      const rest = relPath.replace(/^inbox\//, '');
      const full = join(home, 'inbox', rest);
      mkdirSync(join(full, '..'), { recursive: true });
      writeFileSync(full, content);
      return `inbox/${rest}`;
    },
  };
}
