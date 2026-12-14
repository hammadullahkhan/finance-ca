import Database from 'better-sqlite3';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { LATEST_SCHEMA_VERSION, migrate, NewerSchemaError, openDatabase, schemaVersion, type DB } from '../src/store/db.js';
import { MIGRATIONS } from '../src/store/migrations.js';
import { ensureAccount, makeAccountId } from '../src/store/repositories/accounts.js';
import { applySensitiveCategories, listCategories, seedDefaultCategories } from '../src/store/repositories/categories.js';
import { deleteBatch, findOverlappingBatches, insertBatch, type BatchRow } from '../src/store/repositories/batches.js';
import { insertTransaction, countTransactions } from '../src/store/repositories/transactions.js';

const clock = (): string => '2026-12-10T00:00:00.000Z';

function batch(overrides: Partial<BatchRow> = {}): BatchRow {
  return {
    batch_id: 'b_1',
    account_id: 'td-chequing-0000',
    source_path: 'statements/a.csv',
    source_sha256: 'sha-a',
    parser_id: 'td-chequing-csv',
    parser_version: 1,
    period_from: '2026-11-01',
    period_to: '2026-11-30',
    period_source: 'derived_from_rows',
    opening_balance_cents: 0,
    closing_balance_cents: 0,
    balance_reconciles: 1,
    rows_parsed: 0,
    rows_inserted: 0,
    rows_failed: 0,
    warnings_json: '[]',
    failed_rows_json: '[]',
    ingested_at: clock(),
    ...overrides,
  };
}

function txn(id: string, overrides: Record<string, unknown> = {}): Parameters<typeof insertTransaction>[1] {
  return {
    id,
    account_id: 'td-chequing-0000',
    batch_id: 'b_1',
    txn_date: '2026-11-14',
    posted_date: null,
    amount_cents: -8930,
    raw_description: 'FAKE GROCER',
    natural_key: `nk-${id}`,
    ...overrides,
  } as Parameters<typeof insertTransaction>[1];
}

let db: DB;
beforeEach(() => {
  db = openDatabase(':memory:');
  seedDefaultCategories(db, clock);
  ensureAccount(db, clock, { accountId: 'td-chequing-0000', institution: 'TD', kind: 'chequing', mask: '0000' });
  insertBatch(db, batch());
});

describe('schema', () => {
  it('migrates to the latest version and is idempotent', () => {
    const latest = MIGRATIONS[MIGRATIONS.length - 1]?.version;
    expect(schemaVersion(db)).toBe(latest);
    migrate(db);
    expect(schemaVersion(db)).toBe(latest);
  });

  it('refuses a database from a newer version and leaves it unchanged', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mcf-db-')), 'finance.db');
    openDatabase(file).close();
    const raw = new Database(file);
    raw.prepare(`UPDATE schema_meta SET value = ? WHERE key = 'schema_version'`).run(String(LATEST_SCHEMA_VERSION + 1));
    raw.close();
    expect(() => openDatabase(file)).toThrow(NewerSchemaError);
    expect(() => openDatabase(file)).toThrow(/Upgrade mcp-canadian-finance/);
    const check = new Database(file);
    expect(schemaVersion(check)).toBe(LATEST_SCHEMA_VERSION + 1);
    check.close();
  });

  it('backs up an older database before migrating it, once', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mcf-db-')), 'finance.db');
    const old = LATEST_SCHEMA_VERSION - 1;
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(`CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`);
    // One transaction: a disk sync per statement took over 5 s on a slow CI disk.
    raw.transaction(() => {
      for (const m of MIGRATIONS) if (m.version <= old) raw.exec(m.sql);
    })();
    raw.prepare(`INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)`).run(String(old));
    raw.close();

    openDatabase(file).close();
    const backup = `${file}.pre-v${old}.bak`;
    expect(existsSync(backup)).toBe(true);
    const copy = new Database(backup, { readonly: true });
    expect(schemaVersion(copy)).toBe(old);
    copy.close();
    const now = new Database(file, { readonly: true });
    expect(schemaVersion(now)).toBe(LATEST_SCHEMA_VERSION);
    now.close();
    // Already current: no new backup, and reopening works.
    openDatabase(file).close();
    expect(existsSync(`${file}.pre-v${LATEST_SCHEMA_VERSION}.bak`)).toBe(false);
  });

  it('migration 8 rebuilds accounts without losing a row that refers to one', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mcf-db-')), 'finance.db');
    const raw = new Database(file);
    raw.pragma('foreign_keys = ON');
    raw.exec(`CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`);
    // One transaction: a disk sync per statement took over 5 s on a slow CI disk.
    raw.transaction(() => {
      for (const m of MIGRATIONS) if (m.version <= 7) raw.exec(m.sql);
    })();
    raw.prepare(`INSERT INTO schema_meta (key, value) VALUES ('schema_version', '7')`).run();
    raw.exec(`INSERT INTO accounts VALUES ('a1', 'TD', 'chequing', 'Main', 'CAD', '0001', '2020-01-01', NULL, 'x');
      INSERT INTO balances VALUES ('a1', '2026-11-30', 100, 'user_stated', NULL);
      INSERT INTO account_facts VALUES ('a1', 'balance_cents', '100', 'int_cents', 'user_stated', '2026-11-30', 'x');`);
    raw.close();
    const now = openDatabase(file);
    expect(now.prepare(`SELECT * FROM accounts`).all()).toEqual([
      { account_id: 'a1', institution: 'TD', kind: 'chequing', nickname: 'Main', currency: 'CAD', mask: '0001', opened_date: '2020-01-01', closed_date: null, created_at: 'x' },
    ]);
    now.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('car', 'TD', 'loan', 'x')`).run();
    expect(() => now.prepare(`INSERT INTO accounts (account_id, institution, kind, created_at) VALUES ('z', 'TD', 'yacht', 'x')`).run()).toThrow(/CHECK/);
    // Rows that name an account still must, under the rebuilt table.
    expect(() => now.prepare(`DELETE FROM accounts WHERE account_id = 'a1'`).run()).toThrow(/FOREIGN KEY/);
    now.close();
  });

  it('a new database gets no backup', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'mcf-db-')), 'finance.db');
    openDatabase(file).close();
    expect(existsSync(`${file}.pre-v0.bak`)).toBe(false);
  });

  it('has no REAL column anywhere (CLAUDE.md rule 2)', () => {
    const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[];
    for (const { name } of tables) {
      const cols = db.prepare(`PRAGMA table_info(${name})`).all() as { type: string }[];
      for (const c of cols) expect(c.type.toUpperCase()).not.toMatch(/REAL|FLOA|DOUB/);
    }
  });

  it('rejects a fractional amount (STRICT table)', () => {
    expect(() => insertTransaction(db, txn('t1', { amount_cents: 89.3 }))).toThrow();
  });

  it('rejects a malformed date', () => {
    expect(() => insertTransaction(db, txn('t1', { txn_date: '11/14/2026' }))).toThrow();
  });

  it('rejects an account mask that is not exactly 4 digits (rule 8)', () => {
    expect(() =>
      ensureAccount(db, clock, { accountId: 'x', institution: 'TD', kind: 'chequing', mask: '123456789' }),
    ).toThrow();
  });

  it('deduplicates on (account_id, natural_key)', () => {
    expect(insertTransaction(db, txn('t1'))).toBe(true);
    expect(insertTransaction(db, txn('t2', { natural_key: 'nk-t1' }))).toBe(false);
    expect(countTransactions(db)).toBe(1);
  });
});

describe('categories', () => {
  it('seeds every category that doc 05 §4 maps to a CRA line', () => {
    const names = new Set(listCategories(db).map((c) => c.name));
    for (const n of ['Childcare', 'Pharmacy', 'Dental', 'Vision', 'Practitioners', 'Donations', 'Tuition', 'Union Dues', 'Home Office', 'Moving']) {
      expect(names).toContain(n);
    }
  });

  it('marks the Health subtree sensitive and transfer categories as transfers', () => {
    const byName = new Map(listCategories(db).map((c) => [c.name, c]));
    expect(byName.get('Pharmacy')?.is_sensitive).toBe(1);
    expect(byName.get('Groceries')?.is_sensitive).toBe(0);
    expect(byName.get('Credit Card Payment')?.is_transfer).toBe(1);
    expect(byName.get('Investments')?.is_transfer).toBe(1);
    expect(byName.get('Dining')?.is_transfer).toBe(0);
  });

  it('seeding twice changes nothing', () => {
    const before = listCategories(db).length;
    seedDefaultCategories(db, clock);
    expect(listCategories(db).length).toBe(before);
  });

  it('applies the sensitive_categories setting and rejects unknown names', () => {
    applySensitiveCategories(db, ['Dental']);
    const byName = new Map(listCategories(db).map((c) => [c.name, c]));
    expect(byName.get('Dental')?.is_sensitive).toBe(1);
    expect(byName.get('Pharmacy')?.is_sensitive).toBe(0);
    expect(() => applySensitiveCategories(db, ['Nope'])).toThrow(/Nope/);
  });
});

describe('batches', () => {
  it('finds overlapping periods (inclusive) for the same account only', () => {
    expect(findOverlappingBatches(db, 'td-chequing-0000', '2026-11-30', '2026-12-31')).toHaveLength(1);
    expect(findOverlappingBatches(db, 'td-chequing-0000', '2026-12-01', '2026-12-31')).toHaveLength(0);
    expect(findOverlappingBatches(db, 'other', '2026-11-01', '2026-11-30')).toHaveLength(0);
  });

  it('deleteBatch removes the batch and its transactions', () => {
    insertTransaction(db, txn('t1'));
    db.transaction(() => deleteBatch(db, 'b_1'))();
    expect(countTransactions(db)).toBe(0);
    expect(findOverlappingBatches(db, 'td-chequing-0000', '2026-11-01', '2026-11-30')).toHaveLength(0);
  });
});

describe('makeAccountId', () => {
  it('builds a stable id', () => {
    expect(makeAccountId('TD', 'credit_card', '4417')).toBe('td-credit-card-4417');
    expect(makeAccountId('TD', 'chequing', null)).toBe('td-chequing');
  });
});
