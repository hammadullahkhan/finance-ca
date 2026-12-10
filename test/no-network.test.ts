/**
 * Release gate (CLAUDE.md rule 5): the server opens no socket and makes no
 * HTTP request at runtime — no telemetry, no update check, no rate lookup.
 *
 * Two layers:
 *   1. static: no file in src/ imports a networking module or calls fetch;
 *   2. runtime: with every outbound path trapped, the server is started, every
 *      tool is called, and statements in each supported format (CSV, OFX, PDF)
 *      are ingested. Any attempt is recorded and fails the test.
 */
import dgram from 'node:dgram';
import dns from 'node:dns';
import { readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';
import { makePdf } from './helpers/make-pdf.js';

const SRC = join(import.meta.dirname, '..', 'src');
const FIXTURES = join(import.meta.dirname, 'fixtures');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
}

const NETWORK_IMPORT = /from\s+['"](node:)?(net|tls|http|https|http2|dgram|dns|dns\/promises|undici|ws|axios|node-fetch|got)['"]|import\(\s*['"](node:)?(net|tls|http|https|http2|dgram|dns)['"]\s*\)/;
const NETWORK_CALL = /\bfetch\s*\(|\bWebSocket\b|\bXMLHttpRequest\b|\bEventSource\b/;

describe('no network: static scan of src/', () => {
  it('no networking imports or calls', () => {
    const hits = sourceFiles(SRC).flatMap((f) =>
      readFileSync(f, 'utf8')
        .split(/\r?\n/)
        .flatMap((l, i) => (NETWORK_IMPORT.test(l) || NETWORK_CALL.test(l) ? [`${relative(SRC, f)}:${i + 1}: ${l.trim()}`] : [])),
    );
    expect(hits).toEqual([]);
  });
});

describe('no network: runtime trap', () => {
  const attempts: string[] = [];
  const restore: (() => void)[] = [];
  const trap = <T extends object, K extends keyof T>(obj: T, key: K, label: string): void => {
    const original = obj[key];
    obj[key] = function trapped(...args: unknown[]) {
      attempts.push(`${label}(${JSON.stringify(args[0] ?? '').slice(0, 80)})`);
      throw new Error(`network access blocked by test: ${label}`);
    } as T[K];
    restore.push(() => {
      obj[key] = original;
    });
  };

  beforeAll(() => {
    trap(net.Socket.prototype, 'connect', 'net.Socket.connect');
    trap(dgram, 'createSocket', 'dgram.createSocket');
    trap(dns, 'lookup', 'dns.lookup');
    trap(dns, 'resolve', 'dns.resolve');
    trap(globalThis, 'fetch', 'fetch');
  });
  afterAll(() => {
    for (const r of restore.reverse()) r();
  });

  it('starts, answers every tool, and ingests CSV, OFX and PDF without touching the network', async () => {
    // The trap is armed: a direct connect and a fetch are both caught.
    expect(() => net.connect({ port: 9, host: '127.0.0.1' })).toThrow(/blocked/);
    await expect(Promise.resolve().then(() => fetch('http://127.0.0.1:9/'))).rejects.toThrow(/blocked/);
    expect(attempts).toHaveLength(2);
    attempts.length = 0;

    const h = await createHarness();
    const files: [string, Buffer][] = [
      ['td-chequing.csv', readFileSync(join(FIXTURES, 'td-chequing-csv', 'typical.csv'))],
      ['rbc-visa.csv', readFileSync(join(FIXTURES, 'bank-csv', 'rbc', 'visa.csv'))],
      ['download.ofx', readFileSync(join(FIXTURES, 'ofx', 'typical-chequing.ofx'))],
      ['td-visa.pdf', makePdf(readFileSync(join(FIXTURES, 'td-credit-card-pdf', 'typical.txt'), 'utf8'))],
    ];
    for (const [name, bytes] of files) {
      const r = (await h.call('ingest_statement', { path: h.putStatement(name, bytes) })) as { status: string };
      expect(r.status, name).toBe('ok');
    }
    const { tools } = await h.client.listTools();
    expect(tools.length).toBeGreaterThan(20);
    for (const t of tools) {
      // Empty arguments: tools with required inputs answer with a validation error, which is fine here.
      await h.client.callTool({ name: t.name, arguments: {} });
    }
    expect(attempts).toEqual([]);
  });
});
