/**
 * End-to-end: the Claude Desktop extension (.mcpb). It is built, unpacked outside the repo (so a dependency left out of
 * it is missing, not borrowed), and started the way its own manifest says. The process is made to look like an Electron
 * utility process, which is what Claude Desktop's built-in Node is: pdfjs takes that for a browser, and before
 * src/ingest/pdf/layout.ts handled it every PDF statement failed there and nowhere else.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { crc32, inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../../src/server/tools/index.js';
import { makePdf } from '../helpers/make-pdf.js';

const ROOT = join(import.meta.dirname, '..', '..');

interface Manifest {
  long_description: string;
  version: string;
  server: { entry_point: string; mcp_config: { command: string; args: string[]; env: Record<string, string> } };
  compatibility: { platforms: string[] };
  user_config: Record<string, { type: string; required: boolean }>;
}

/** Reads the archive from its central directory, as an unzip program does. */
function unzip(zip: Buffer): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength);
    const local = zip.readUInt32LE(at + 42);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = inflateRawSync(zip.subarray(start, start + size));
    if (crc32(data) !== zip.readUInt32LE(at + 16)) throw new Error(`bad checksum: ${name}`);
    out.set(name, data);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return out;
}

let files = new Map<string, Buffer>();
let dir = '';
let manifest: Manifest;
let client: Client | undefined;

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, 'scripts', 'build-extension.mjs')], { cwd: ROOT });
  const built = readdirSync(join(ROOT, 'build')).filter((f) => f.endsWith(`-${process.platform}.mcpb`));
  expect(built).toHaveLength(1);
  files = unzip(readFileSync(join(ROOT, 'build', built[0] ?? '')));
  dir = mkdtempSync(join(tmpdir(), 'mcf-ext-'));
  for (const [name, data] of files) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), data);
  }
  manifest = JSON.parse(files.get('manifest.json')?.toString('utf8') ?? '') as Manifest;
}, 120000);

afterAll(async () => {
  await client?.close();
});

describe('the Claude Desktop extension', () => {
  it('holds the server, its licence texts and one system’s SQLite, and no private or development file', () => {
    const names = [...files.keys()];
    expect(names).toEqual(expect.arrayContaining(['manifest.json', 'dist/index.js', 'LICENSE', 'node_modules/better-sqlite3/LICENSE']));
    expect(names.filter((f) => /\.node$/.test(f) && !f.includes(`/prebuilds/${process.platform}`))).toEqual([]);
    expect(names.filter((f) => /^(src|test|statements|inbox|exports|data|config|docs)\//.test(f) || /\.(csv|ofx|qfx|pdf|db|map)$/.test(f))).toEqual([]);
    expect(names.filter((f) => /node_modules\/(vitest|typescript|eslint)\//.test(f))).toEqual([]);
    expect(manifest.long_description).toMatch(/Build: \d{4}-\d\d-\d\d(, commit [0-9a-f]{7,}( with uncommitted changes)?)?\.$/);
    expect(manifest.compatibility.platforms).toEqual([process.platform]);
    expect(manifest.user_config['data_folder']).toMatchObject({ type: 'directory', required: false, default: '' });
    expect(manifest.user_config['province']).toMatchObject({ type: 'string', required: false });
  });

  it('starts as its manifest says, with a new empty folder, and reads a PDF statement inside a desktop app', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mcf-ext-home-'));
    const preload = join(home, 'electron.cjs');
    writeFileSync(
      preload,
      `Object.defineProperty(process, 'versions', { value: { ...process.versions, electron: '45.0.0' } });
       Object.defineProperty(process, 'type', { value: 'utility' });`,
    );
    const { command, args, env } = manifest.server.mcp_config;
    expect(command).toBe('node');
    const fill = (s: string): string => s.replaceAll('${__dirname}', dir).replaceAll('${user_config.data_folder}', home).replaceAll('${user_config.province}', ' bc ');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['-r', preload, ...args.map(fill)],
      env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, fill(v)])),
      cwd: tmpdir(),
      stderr: 'pipe',
    });
    client = new Client({ name: 'extension', version: '0' });
    await client.connect(transport);
    expect(client.getServerVersion()).toMatchObject({ version: manifest.version });
    expect((await client.listTools()).tools).toHaveLength(ALL_TOOLS.length);
    // The skills ride along as prompts: Claude Desktop has no plugin to bring them.
    const skills = readdirSync(join(ROOT, 'plugin', 'skills')).sort();
    expect((await client.listPrompts()).prompts.map((p) => p.name)).toEqual(skills);

    const call = async (name: string, a: Record<string, unknown> = {}): Promise<Record<string, unknown>> => {
      const res = await (client as Client).callTool({ name, arguments: a });
      const text = (res.content as { text: string }[])[0]?.text ?? '';
      if (res.isError === true) throw new Error(`${name}: ${text}`);
      return JSON.parse(text) as Record<string, unknown>;
    };
    await call('list_pending_statements');
    // The server made the inbox in the new folder.
    const spec = readFileSync(join(ROOT, 'test', 'fixtures', 'td-credit-card-pdf', 'typical.txt'), 'utf8');
    writeFileSync(join(home, 'inbox', 'card.pdf'), makePdf(spec));
    expect(await call('ingest_statement', { path: 'inbox/card.pdf' })).toMatchObject({ status: 'ok', balance_reconciles: true });
    expect(await call('estimate_tax', { tax_year: 2026, province: 'ON', employment_income_cents: 10000000 })).toMatchObject({ rules_data_status: 'verified' });
    // The Province field reaches the server.
    expect(await call('estimate_tax', { tax_year: 2026, employment_income_cents: 10000000 })).toMatchObject({ province: 'BC', province_source: 'extension_setting' });
    expect(existsSync(join(home, 'data', 'finance.db'))).toBe(true);
  }, 60000);
});
