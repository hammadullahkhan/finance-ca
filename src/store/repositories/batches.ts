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

export const DEDUPLICATED = 'period_overlap_deduplicated';

const warningsOf = (b: BatchRow): { code: string; message: string }[] => JSON.parse(b.warnings_json) as { code: string; message: string }[];
const skippedSharedRows = (b: BatchRow): boolean => warningsOf(b).some((w) => w.code === DEDUPLICATED);

/**
 * Rows of `batchId` that a later file also holds, with the batch to keep each
 * under. A date-range export overlapping a stored one skips the rows they
 * share (it was checked to hold exactly the same ones), so the earlier batch
 * owns them on behalf of both: they are the later file's rows as much as its own.
 */
export function rowsSharedWithLaterBatches(db: DB, batchId: string): { id: string; natural_key: string; txn_date: string; keepUnder: string }[] {
  const batch = getBatch(db, batchId);
  if (!batch) return [];
  // rowid order is ingest order (ids are content hashes, and two ingests can share a timestamp).
  const later = (
    db
      .prepare(
        `SELECT o.* FROM ingest_batches o JOIN ingest_batches b ON b.batch_id = ?
         WHERE o.account_id = b.account_id AND o.rowid > b.rowid AND o.period_from <= b.period_to AND o.period_to >= b.period_from ORDER BY o.rowid`,
      )
      .all(batchId) as BatchRow[]
  ).filter(skippedSharedRows);
  if (later.length === 0) return [];
  const rows = db.prepare(`SELECT id, natural_key, txn_date FROM transactions WHERE batch_id = ? ORDER BY txn_date, id`).all(batchId) as { id: string; natural_key: string; txn_date: string }[];
  return rows.flatMap((r) => {
    const owner = later.find((o) => (o.period_from ?? '') <= r.txn_date && r.txn_date <= (o.period_to ?? ''));
    return owner ? [{ ...r, keepUnder: owner.batch_id }] : [];
  });
}

/** Passes rows and balances another stored file also states to that file's batch, before `batchId` goes. */
function handOver(db: DB, batchId: string): void {
  const batch = getBatch(db, batchId);
  if (!batch) return;
  const gained = new Map<string, number>();
  const move = db.prepare(`UPDATE transactions SET batch_id = ? WHERE id = ?`);
  for (const r of rowsSharedWithLaterBatches(db, batchId)) {
    move.run(r.keepUnder, r.id);
    gained.set(r.keepUnder, (gained.get(r.keepUnder) ?? 0) + 1);
  }
  for (const [id, n] of gained) {
    const b = getBatch(db, id);
    if (!b) continue;
    updateBatchCounts(db, id, b.rows_inserted + n);
    // Every row of the file is its own again, so nothing about it was skipped any more.
    if (b.rows_inserted + n === b.rows_parsed) {
      db.prepare(`UPDATE ingest_batches SET warnings_json = ? WHERE batch_id = ?`).run(JSON.stringify(warningsOf(b).filter((w) => w.code !== DEDUPLICATED)), id);
    }
  }

  // One balance is kept per date, under the last file that stated it; another file may state the same one.
  const others = db.prepare(`SELECT * FROM ingest_batches WHERE account_id = ? AND batch_id != ? AND closing_balance_cents IS NOT NULL ORDER BY rowid`).all(batch.account_id, batchId) as BatchRow[];
  const balances = db.prepare(`SELECT as_of_date, source FROM balances WHERE batch_id = ?`).all(batchId) as { as_of_date: string; source: string }[];
  const keep = db.prepare(`UPDATE balances SET batch_id = ?, balance_cents = ? WHERE account_id = ? AND as_of_date = ? AND source = ?`);
  for (const bal of balances) {
    const d = bal.as_of_date;
    for (const o of others) {
      if (o.closing_balance_cents === null || o.period_from === null || o.period_to === null) continue;
      if (bal.source === 'statement' ? o.period_to !== d : o.balance_reconciles !== 1 || d < o.period_from || d >= o.period_to) continue;
      // As monthEndBalances: the closing balance less every later amount the file holds, its shared rows included.
      const after = db
        .prepare(`SELECT COALESCE(SUM(amount_cents), 0) FROM transactions WHERE account_id = ? AND txn_date > ? AND txn_date <= ? AND (batch_id = ? OR ?)`)
        .pluck()
        .get(batch.account_id, d, o.period_to, o.batch_id, skippedSharedRows(o) ? 1 : 0) as number;
      keep.run(o.batch_id, o.closing_balance_cents - (bal.source === 'statement' ? 0 : after), batch.account_id, d, bal.source);
      break;
    }
  }
}

/**
 * Deletes a batch and everything that hangs off it, except what another stored
 * file also holds, which stays under that file. Call inside a transaction.
 */
export function deleteBatch(db: DB, batchId: string): void {
  handOver(db, batchId);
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
