/**
 * End-to-end: the server as npm would install it. `npm pack` builds the
 * tarball from the package.json "files" list; it is unpacked into a temporary
 * folder and started from there over stdio. This catches what running from the
 * repo cannot: a file the server needs at runtime (rules data, package.json for
 * the version) left out of the package. Offline: the unpacked package borrows
 * this repo's installed dependencies instead of fetching them.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
let pkgDir = '';
let client: Client | undefined;
let files: string[] = [];

beforeAll(() => {
  const work = mkdtempSync(join(tmpdir(), 'mcf-pack-'));
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const out = execFileSync(npm, ['pack', '--json', '--ignore-scripts', '--pack-destination', work], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
  const packed = JSON.parse(out) as { filename: string; files: { path: string }[] }[];
  files = packed[0]?.files.map((f) => f.path.replace(/\\/g, '/')) ?? [];
  // A relative name with cwd: GNU tar (Git for Windows) reads "C:\…" as host:path.
  execFileSync('tar', ['-xzf', packed[0]?.filename ?? ''], { cwd: work });
  pkgDir = join(work, 'package');
  // Borrow the installed dependencies (a junction on Windows needs no privileges).
  symlinkSync(join(ROOT, 'node_modules'), join(pkgDir, 'node_modules'), 'junction');
}, 120000);

afterAll(async () => {
  await client?.close();
});

describe('the packed package', () => {
  it('contains the built server and the rules data, and no source, tests or fixtures', () => {
    expect(files).toContain('dist/index.js');
    expect(files).toContain('package.json');
    expect(files.some((f) => /^dist\/rules\/data\/\d{4}\.json$/.test(f))).toBe(true);
    expect(files.filter((f) => /^(src|test|statements|data|config)\//.test(f) || /\.(csv|ofx|qfx|pdf|db)$/.test(f))).toEqual([]);
  });

  it('starts from the unpacked folder and answers a rules-backed tool', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mcf-pack-home-'));
    mkdirSync(join(home, 'statements'), { recursive: true });
    const transport = new StdioClientTransport({ command: process.execPath, args: [join(pkgDir, 'dist', 'index.js'), '--home', home], stderr: 'pipe' });
    client = new Client({ name: 'pack', version: '0' });
    await client.connect(transport);
    const version = (JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version: string }).version;
    expect(client.getServerVersion()).toMatchObject({ name: 'finance-ca', version });
    expect((await client.listTools()).tools.length).toBeGreaterThan(20);
    const res = await client.callTool({ name: 'list_potential_deductions', arguments: {} });
    expect(res.isError).not.toBe(true);
    expect(existsSync(join(pkgDir, 'dist', 'rules', 'data'))).toBe(true);
    expect(readdirSync(join(pkgDir, 'dist', 'rules', 'data')).length).toBeGreaterThan(0);
  }, 60000);
});

describe('the Claude Code plugin', () => {
  it('starts the installed package through its launcher, with the settings Claude Code passes', async () => {
    // The layout the launcher installs into: <plugin data>/server-<version>/node_modules/finance-ca.
    const version = (JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as { version: string }).version;
    const data = mkdtempSync(join(tmpdir(), 'fca-plugin-data-'));
    mkdirSync(join(data, `server-${version}`, 'node_modules'), { recursive: true });
    symlinkSync(pkgDir, join(data, `server-${version}`, 'node_modules', 'finance-ca'), 'junction');
    const home = mkdtempSync(join(tmpdir(), 'fca-plugin-home-'));
    // As .mcp.json passes them: the data folder chosen at enable time, the province left blank.
    const mcp = JSON.parse(readFileSync(join(ROOT, 'plugin', '.mcp.json'), 'utf8')) as { mcpServers: Record<string, { args: string[]; env: Record<string, string> }> };
    const server = mcp.mcpServers['finance-ca'];
    const fill = (s: string): string => s.replace('${CLAUDE_PLUGIN_ROOT}', join(ROOT, 'plugin')).replace('${user_config.data_folder}', home).replace('${user_config.province}', '');
    const env = Object.fromEntries(Object.entries(server?.env ?? {}).map(([k, v]) => [k, fill(v)]));
    const transport = new StdioClientTransport({ command: process.execPath, args: (server?.args ?? []).map(fill), env: { PATH: process.env['PATH'] ?? '', CLAUDE_PLUGIN_DATA: data, ...env }, stderr: 'pipe' });
    const plugin = new Client({ name: 'plugin', version: '0' });
    try {
      await plugin.connect(transport);
      expect(plugin.getServerVersion()).toMatchObject({ name: 'finance-ca', version });
      const listed = await plugin.callTool({ name: 'list_pending_statements', arguments: {} });
      expect(listed.isError).not.toBe(true);
      const text = (listed.content as { text: string }[])[0]?.text ?? '';
      expect(JSON.parse(text)).toMatchObject({ inbox_folder: expect.stringContaining('inbox') });
      expect(existsSync(join(home, 'statements', 'inbox'))).toBe(true);
    } finally {
      await plugin.close();
    }
  }, 60000);
});
