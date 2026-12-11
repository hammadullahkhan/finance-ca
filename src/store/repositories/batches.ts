import type { DB } from '../db.js';
import type { IsoDate, PeriodSource } from '../../types.js';

export interface BatchRow {
  batch_id: string;
  account_id: string;
  source_path: string;
  source_sha256: string;
  parser_id: string;
  parser_version: number;
  period_from: IsoDate | null;
  period_to: IsoDate | null;
  period_source: PeriodSource;
  opening_balance_cents: number | null;
  closing_balance_cents: number | null;
  balance_reconciles: 0 | 1 | null;
  rows_parsed: number;
  rows_inserted: number;
  rows_failed: number;
  warnings_json: string;
  failed_rows_json: string;
  ingested_at: string;
}

export function insertBatch(db: DB, b: BatchRow): void {
  db.prepare(
    `INSERT INTO ingest_batches (
       batch_id, account_id, source_path, source_sha256, parser_id, parser_version,
       period_from, period_to, period_source, opening_balance_cents, closing_balance_cents,
       balance_reconciles, rows_parsed, rows_inserted, rows_failed, warnings_json, failed_rows_json, ingested_at)
     VALUES (
       @batch_id, @account_id, @source_path, @source_sha256, @parser_id, @parser_version,
       @period_from, @period_to, @period_source, @opening_balance_cents, @closing_balance_cents,
       @balance_reconciles, @rows_parsed, @rows_inserted, @rows_failed, @warnings_json, @failed_rows_json, @ingested_at)`,
  ).run(b);
}

export function updateBatchCounts(db: DB, batchId: string, rowsInserted: number): void {
  db.prepare(`UPDATE ingest_batches SET rows_inserted = ? WHERE batch_id = ?`).run(rowsInserted, batchId);
}

export function getBatch(db: DB, batchId: string): BatchRow | undefined {
  return db.prepare(`SELECT * FROM ingest_batches WHERE batch_id = ?`).get(batchId) as BatchRow | undefined;
}

export function findBatchBySha(db: DB, sha256: string): BatchRow | undefined {
  return db.prepare(`SELECT * FROM ingest_batches WHERE source_sha256 = ?`).get(sha256) as BatchRow | undefined;
}

/** Batches for the account whose period intersects [from, to] (inclusive). */
export function findOverlappingBatches(db: DB, accountId: string, from: IsoDate, to: IsoDate): BatchRow[] {
  return db
    .prepare(
      `SELECT * FROM ingest_batches
       WHERE account_id = ? AND period_from IS NOT NULL AND period_to IS NOT NULL
         AND period_from <= ? AND period_to >= ?
       ORDER BY period_from, batch_id`,
    )
    .all(accountId, to, from) as BatchRow[];
}

/** Batches whose balance did not reconcile and whose period intersects [from, to]. */
export function findUnreconciledBatches(db: DB, from: IsoDate | null, to: IsoDate | null, accountIds?: readonly string[]): BatchRow[] {
  return batchesInRange(db, 'balance_reconciles = 0', from, to, accountIds);
}

/** Batches in range stored with rows that could not be read: totals over their period are missing those rows. */
export function findBatchesWithFailedRows(db: DB, from: IsoDate | null, to: IsoDate | null, accountIds?: readonly string[]): BatchRow[] {
  return batchesInRange(db, 'rows_failed > 0', from, to, accountIds);
}

function batchesInRange(db: DB, condition: string, from: IsoDate | null, to: IsoDate | null, accountIds?: readonly string[]): BatchRow[] {
  const where = [condition];
  const params: (string | number)[] = [];
  if (to) {
    where.push('(period_from IS NULL OR period_from <= ?)');
    params.push(to);
  }
  if (from) {
    where.push('(period_to IS NULL OR period_to >= ?)');
    params.push(from);
  }
  if (accountIds && accountIds.length > 0) {
    where.push(`account_id IN (${accountIds.map(() => '?').join(',')})`);
    params.push(...accountIds);
  }
  return db.prepare(`SELECT * FROM ingest_batches WHERE ${where.join(' AND ')}`).all(...params) as BatchRow[];
}

/** Deletes a batch and everything that hangs off it. Call inside a transaction. */
export function deleteBatch(db: DB, batchId: string): void {
  // Unpair the partners in other batches; a category the detector set goes too.
  // The pipeline re-runs categorization and pairing afterwards.
  db.prepare(
    `UPDATE transactions SET transfer_pair_id = NULL, is_transfer = 0, transfer_source = NULL,
       category = CASE WHEN category_source = 'transfer:paired' THEN NULL ELSE category END,
       category_source = CASE WHEN category_source = 'transfer:paired' THEN NULL ELSE category_source END
     WHERE transfer_pair_id IN (SELECT id FROM transactions WHERE batch_id = ?)`,
  ).run(batchId);
  db.prepare(`DELETE FROM recurring_members WHERE transaction_id IN (SELECT id FROM transactions WHERE batch_id = ?)`).run(batchId);
  db.prepare(`DELETE FROM transactions WHERE batch_id = ?`).run(batchId);
  db.prepare(`DELETE FROM balances WHERE batch_id = ?`).run(batchId);
  db.prepare(`DELETE FROM ingest_batches WHERE batch_id = ?`).run(batchId);
}
