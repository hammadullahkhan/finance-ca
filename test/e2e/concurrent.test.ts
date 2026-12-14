/**
 * Two server processes on one database (Claude Desktop and a CLI client, say).
 * Separate processes share no memory, so only SQLite's locking keeps them
 * apart: a fresh database must be migrated once, and the same or overlapping
 * statements ingested at the same moment must be stored once — every process
 * gets a plain answer, none an internal error.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const dist = (p: string): string => pathToFileURL(join(ROOT, 'dist', p)).href;
const TYPICAL = readFileSync(join(ROOT, 'test', 'fixtures', 'td-chequing-csv', 'typical.csv'));

/** A child that waits for a shared start time, opens the app and ingests one file. */
const CHILD = `
const [home, file, startAt] = process.argv.slice(1);
while (Date.now() < Number(startAt)) {}
const { createApp } = await import(${JSON.stringify(dist('app.js'))});
const { ingestStatement } = await import(${JSON.stringify(dist('ingest/pipeline.js'))});
try {
  const ctx = createApp(home);
  const r = await ingestStatement(ctx, { path: file, bank: 'TD', format: 'chequing_csv' });
  console.log(JSON.stringify({ status: r.status }));
} catch (err) {
  console.log(JSON.stringify({ error: String(err && err.stack || err) }));
}
`;

function run(home: string, file: string, startAt: number): Promise<{ status?: string; error?: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['--input-type=module', '-e', CHILD, home, file, String(startAt)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    p.stdout.on('data', (d: Buffer) => (out += d.toString()));
    p.stderr.on('data', (d: Buffer) => (err += d.toString()));
    p.on('close', () => {
      const last = out.trim().split('\n').pop() ?? '';
      try {
        resolve(JSON.parse(last) as { status?: string; error?: string });
      } catch {
        resolve({ error: `no result; stderr: ${err.slice(0, 500)}` });
      }
    });
  });
}

function freshHome(files: Record<string, Buffer | string>): string {
  const home = mkdtempSync(join(tmpdir(), 'mcf-concurrent-'));
  mkdirSync(join(home, 'config'));
  writeFileSync(join(home, 'config', 'settings.json'), '{}');
  mkdirSync(join(home, 'statements'));
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(home, 'statements', name), bytes);
  return home;
}

const count = (home: string, sql: string): number => {
  const db = new Database(join(home, 'data', 'finance.db'), { readonly: true });
  try {
    return (db.prepare(sql).get() as { n: number }).n;
  } finally {
    db.close();
  }
};

describe('several processes on one database', () => {
  it('a fresh database is created once and the same file is stored once', async () => {
    const home = freshHome({ 'a.csv': TYPICAL });
    const startAt = Date.now() + 1500;
    // Eight at once: creating a new file races on switching it to WAL (SQLITE_BUSY without waiting; seen on Windows CI).
    const results = await Promise.all(Array.from({ length: 8 }, () => run(home, 'statements/a.csv', startAt)));
    expect(results.filter((r) => r.error)).toEqual([]);
    expect(results.map((r) => r.status).sort()).toEqual([...Array<string>(7).fill('already_ingested'), 'ok']);
    expect(count(home, 'SELECT COUNT(*) AS n FROM ingest_batches')).toBe(1);
  }, 60_000);

  it('an older database opened by several processes at once is backed up and upgraded once', async () => {
    const home = freshHome({ 'a.csv': TYPICAL });
    const { MIGRATIONS } = (await import(dist('store/migrations.js'))) as { MIGRATIONS: { version: number; sql: string }[] };
    const latest = Math.max(...MIGRATIONS.map((m) => m.version));
    const old = latest - 1;
    mkdirSync(join(home, 'data'));
    const raw = new Database(join(home, 'data', 'finance.db'));
    raw.pragma('foreign_keys = ON');
    raw.exec('CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    // One transaction: a disk sync per statement took over 5 s on a slow CI disk.
    raw.transaction(() => {
      for (const m of MIGRATIONS) if (m.version <= old) raw.exec(m.sql);
    })();
    raw.prepare("INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)").run(String(old));
    raw.close();

    const startAt = Date.now() + 1500;
    const results = await Promise.all(Array.from({ length: 4 }, () => run(home, 'statements/a.csv', startAt)));
    expect(results.filter((r) => r.error)).toEqual([]);
    expect(count(home, "SELECT CAST(value AS INTEGER) AS n FROM schema_meta WHERE key = 'schema_version'")).toBe(latest);
    expect(existsSync(join(home, 'data', `finance.db.pre-v${old}.bak`))).toBe(true);
    expect(count(home, 'SELECT COUNT(*) AS n FROM ingest_batches')).toBe(1);
  }, 60_000);

  it('overlapping date-range exports ingested at once are stored without double counting', async () => {
    const text = TYPICAL.toString('utf8');
    const lines = text.trimEnd().split(/\r?\n/);
    // Two different files: all rows, and all rows but the last. Their overlap must be deduplicated.
    const home = freshHome({ 'all.csv': text, 'most.csv': lines.slice(0, -1).join('\n') + '\n' });
    const startAt = Date.now() + 1500;
    const results = await Promise.all([run(home, 'statements/all.csv', startAt), run(home, 'statements/most.csv', startAt)]);
    expect(results.filter((r) => r.error)).toEqual([]);
    expect(results.map((r) => r.status)).toEqual(['ok', 'ok']);
    expect(count(home, 'SELECT COUNT(*) AS n FROM transactions')).toBe(lines.length);
  }, 60_000);
});
