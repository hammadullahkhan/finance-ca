import { cachedStatement, type DB } from '../db.js';
import type { IsoDate } from '../../types.js';

export interface TransactionRow {
  id: string;
  account_id: string;
  batch_id: string;
  txn_date: IsoDate;
  posted_date: IsoDate | null;
  amount_cents: number;
  raw_description: string;
  merchant: string | null;
  category: string | null;
  category_source: string | null;
  is_transfer: 0 | 1;
  transfer_pair_id: string | null;
  transfer_source: string | null;
  natural_key: string;
}

export type NewTransaction = Pick<
  TransactionRow,
  'id' | 'account_id' | 'batch_id' | 'txn_date' | 'posted_date' | 'amount_cents' | 'raw_description' | 'natural_key'
> &
  Partial<Pick<TransactionRow, 'merchant' | 'category' | 'category_source' | 'is_transfer' | 'transfer_source'>>;

/** Returns true if inserted, false if (account_id, natural_key) already existed. */
export function insertTransaction(db: DB, t: NewTransaction): boolean {
  const r = cachedStatement(
    db,
    `INSERT INTO transactions (
         id, account_id, batch_id, txn_date, posted_date, amount_cents, raw_description,
         merchant, category, category_source, is_transfer, transfer_source, natural_key)
       VALUES (
         @id, @account_id, @batch_id, @txn_date, @posted_date, @amount_cents, @raw_description,
         @merchant, @category, @category_source, @is_transfer, @transfer_source, @natural_key)
       ON CONFLICT(account_id, natural_key) DO NOTHING`,
  ).run({ merchant: null, category: null, category_source: null, is_transfer: 0, transfer_source: null, ...t });
  return r.changes === 1;
}

/** Natural keys already stored for the account with txn_date in [from, to]. */
export function naturalKeysInRange(db: DB, accountId: string, from: IsoDate, to: IsoDate, exceptBatchId = ''): Set<string> {
  const rows = db
    .prepare(`SELECT natural_key FROM transactions WHERE account_id = ? AND txn_date BETWEEN ? AND ? AND batch_id <> ?`)
    .all(accountId, from, to, exceptBatchId) as { natural_key: string }[];
  return new Set(rows.map((r) => r.natural_key));
}

export function countTransactions(db: DB): number {
  return (db.prepare(`SELECT COUNT(*) AS n FROM transactions`).get() as { n: number }).n;
}
