/**
 * A database file that is not a readable SQLite database (overwritten,
 * truncated by a sync tool or a full disk): startup says so in plain words,
 * changes nothing, and says how to start again. It used to crash with a raw
 * SQLite stack trace.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DamagedDatabaseError, openDatabase } from '../src/store/db.js';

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
