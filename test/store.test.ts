import { beforeEach, describe, expect, it } from 'vitest';
import { migrate, openDatabase, schemaVersion, type DB } from '../src/store/db.js';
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
