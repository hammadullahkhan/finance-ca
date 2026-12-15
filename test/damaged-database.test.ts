/**
 * A database file that is not a readable SQLite database (overwritten,
 * truncated by a sync tool or a full disk): startup says so in plain words,
 * changes nothing, and says how to start again. It used to crash with a raw
 * SQLite stack trace.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createServer } from '../src/server/register.js';
import { defineTool } from '../src/server/tool.js';
import { DamagedDatabaseError, openDatabase, StorageError, storageErrorMessage, unopenable } from '../src/store/db.js';

const fresh = (): string => join(mkdtempSync(join(tmpdir(), 'mcf-dmg-')), 'finance.db');

describe('a damaged database file', () => {
  it.each([
    ['text, not a database', (p: string) => writeFileSync(p, 'this is not a database at all\n'.repeat(200))],
    [
      'a truncated database',
      (p: string) => {
        const db = openDatabase(p);
        db.close();
        const b = readFileSync(p);
        writeFileSync(p, b.subarray(0, Math.floor(b.length / 3)));
      },
    ],
  ])('%s: a plain error, the file left as it was', (_label, damage) => {
    const p = fresh();
    damage(p);
    const before = readFileSync(p);
    let err: unknown;
    try {
      openDatabase(p).close();
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(DamagedDatabaseError);
    expect((err as Error).message).toMatch(/cannot be read as a database .* Nothing was changed, and the statement files .* are untouched\. To start again: rename this file \(for example to finance\.db\.damaged\)/);
    expect(readFileSync(p).equals(before)).toBe(true);
  });

  it('an empty file is a new database, not an error', () => {
    const p = fresh();
    writeFileSync(p, '');
    const db = openDatabase(p);
    expect(db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE name = 'transactions'").pluck().get()).toBe(1);
    db.close();
  });
});

describe('other storage failures', () => {
  it.each([
    ['a parent that is a file', (d: string) => (writeFileSync(join(d, 'afile'), 'x'), join(d, 'afile', 'data', 'finance.db'))],
    ['a path that is a folder', (d: string) => d],
  ])('%s: a plain StorageError naming --home', (_label, make) => {
    const p = make(mkdtempSync(join(tmpdir(), 'mcf-open-')));
    expect(() => openDatabase(p)).toThrow(StorageError);
    expect(() => openDatabase(p)).toThrow(/^cannot open the database at .* check --home \(or CANADIAN_FINANCE_HOME\) and its permissions, .*-wal and .*-shm beside the database if they are there .*\.$/);
  });

  it('a drive that is not connected: says so, instead of a stack trace', () => {
    const missing = Object.assign(new Error("ENOENT: no such file or directory, mkdir 'Q:\\\\finance\\\\data'"), { code: 'ENOENT' });
    expect(unopenable('Q:\\finance\\data\\finance.db', missing)?.message).toMatch(/^cannot open the database at Q:.* the drive is not connected\.$/);
  });

  it('a database file that cannot be written stops the start with the same plain error, and closes it', () => {
    const home = mkdtempSync(join(tmpdir(), 'mcf-ro-'));
    createApp(home).db.close();
    const file = join(home, 'data', 'finance.db');
    chmodSync(file, 0o444);
    try {
      expect(() => createApp(home)).toThrow(StorageError);
      expect(() => createApp(home)).toThrow(/^cannot open the database at .*read-?only.*finance\.db-wal and finance\.db-shm/i);
    } finally {
      // On Linux the failed open leaves -wal and -shm with the database file's read-only mode.
      for (const f of [file, `${file}-wal`, `${file}-shm`]) if (existsSync(f)) chmodSync(f, 0o644);
    }
    createApp(home).db.close();
  });

  it.each([
    ['SQLITE_READONLY', /read-only, so this change was not stored\. Reading still works/],
    ['SQLITE_READONLY_DBMOVED', /read-only/],
    ['SQLITE_FULL', /disk is full, so this change was not stored/],
    ['SQLITE_BUSY', /another process using this data folder .* Call again\.$/],
    ['SQLITE_BUSY_SNAPSHOT', /another process/],
    ['SQLITE_CORRUPT', /damaged .* Statement files are untouched/],
    ['SQLITE_IOERR_WRITE', /disk reported an error .*SQLITE_IOERR_WRITE/],
  ])('%s during a tool call reads plainly', (code, msg) => {
    expect(storageErrorMessage(Object.assign(new Error('x'), { code }))).toMatch(msg);
  });

  it('other errors are left alone', () => {
    expect(storageErrorMessage(Object.assign(new Error('x'), { code: 'SQLITE_CONSTRAINT' }))).toBeNull();
    expect(storageErrorMessage(new Error('x'))).toBeNull();
  });

  it('a tool that hits a full disk returns the plain message', async () => {
    const internal = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const home = mkdtempSync(join(tmpdir(), 'mcf-full-'));
    const ctx = createApp(home, { dbPath: ':memory:' });
    const failing = defineTool({
      name: 'failing_write',
      description: 'test',
      writes: true,
      inputSchema: {},
      handler: () => {
        throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      },
    });
    const server = createServer(ctx, [failing]);
    const client = new Client({ name: 't', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(b), client.connect(a)]);
    const res = await client.callTool({ name: 'failing_write', arguments: {} });
    expect(res.isError).toBe(true);
    expect((res.content as { text: string }[])[0]?.text).toMatch(/^the disk is full, so this change was not stored/);
    internal.mockRestore();
  });
});
