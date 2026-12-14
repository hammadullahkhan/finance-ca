/**
 * Balance continuity between batches of one account: a batch's opening balance
 * must equal the closing balance of the batch just before it. When it does not,
 * either transactions between the two are missing (a day or a download not
 * ingested) or the later file is another account stored under this id (two
 * exports without account numbers). Reconciliation checks each file on its
 * own and cannot see this; month coverage cannot either, since both months
 * are "covered".
 *
 * A format with no opening balance (OFX) gets one here: its closing balance less
 * its rows. A row missing from such a file then shows as a break too.
 *
 * Only batches that do not overlap are compared: a batch whose first day lies
 * inside another batch was deduplicated against it, and its opening balance is
 * mid-way through that batch.
 */
import { addDays } from '../ingest/dates.js';
import type { DB } from '../store/db.js';

export interface BalanceBreak {
  account_id: string;
  earlier_batch_id: string;
  later_batch_id: string;
  /** Last day of the earlier batch and first day of the later one; the missing movement lies between them. */
  between: { from: string; to: string };
  earlier_closing_cents: number;
  later_opening_cents: number;
  difference_cents: number;
}

interface Row {
  batch_id: string;
  account_id: string;
  period_from: string;
  period_to: string;
  opening_balance_cents: number | null;
  closing_balance_cents: number | null;
}

/** Version 1 of the OFX reader took a balance of another day for the closing one, and said so. */
const CLOSING = `(CASE WHEN b.warnings_json LIKE '%"balance_date_differs"%' THEN NULL ELSE b.closing_balance_cents END)`;

export function findBalanceBreaks(db: DB, opts: { from?: string | undefined; to?: string | undefined; accountIds?: readonly string[] | undefined } = {}): BalanceBreak[] {
  const rows = db
    .prepare(
      `SELECT b.batch_id, b.account_id, b.period_from, b.period_to,
              CASE WHEN b.opening_balance_cents IS NULL AND b.rows_failed = 0 AND ${CLOSING} IS NOT NULL THEN ${CLOSING} -
                (SELECT COALESCE(SUM(t.amount_cents), 0) FROM transactions t WHERE t.batch_id = b.batch_id) -
                (SELECT COALESCE(SUM(t.amount_cents), 0) FROM shared_rows s JOIN transactions t ON t.id = s.transaction_id WHERE s.batch_id = b.batch_id)
              ELSE b.opening_balance_cents END AS opening_balance_cents,
              ${CLOSING} AS closing_balance_cents
       FROM ingest_batches b
       WHERE period_from IS NOT NULL AND period_to IS NOT NULL ORDER BY account_id, period_from, period_to, batch_id`,
    )
    .all() as Row[];
  const out: BalanceBreak[] = [];
  for (const later of rows) {
    if (later.opening_balance_cents === null) continue;
    if (opts.accountIds && opts.accountIds.length > 0 && !opts.accountIds.includes(later.account_id)) continue;
    // Another batch covering this one's first day: this one was deduplicated against it, and its
    // opening balance lies inside that batch, so there is nothing between them to check.
    if (rows.some((r) => r !== later && r.account_id === later.account_id && r.period_from <= later.period_from && r.period_to >= later.period_from)) continue;
    // The batch ending last strictly before this one starts.
    let earlier: Row | undefined;
    for (const r of rows) {
      if (r.account_id !== later.account_id || r.period_to >= later.period_from) continue;
      if (!earlier || r.period_to > earlier.period_to || (r.period_to === earlier.period_to && r.batch_id > earlier.batch_id)) earlier = r;
    }
    if (!earlier || earlier.closing_balance_cents === null) continue;
    if (earlier.closing_balance_cents === later.opening_balance_cents) continue;
    const between = { from: earlier.period_to, to: later.period_from };
    // Exports cover whole days, so the missing movement lies strictly between the two; when the files
    // are on adjacent days there is no such day, and both boundary days are the ones in doubt.
    let affected = { from: addDays(between.from, 1), to: addDays(between.to, -1) };
    if (affected.from > affected.to) affected = between;
    if ((opts.to && affected.from > opts.to) || (opts.from && affected.to < opts.from)) continue;
    out.push({
      account_id: later.account_id,
      earlier_batch_id: earlier.batch_id,
      later_batch_id: later.batch_id,
      between,
      earlier_closing_cents: earlier.closing_balance_cents,
      later_opening_cents: later.opening_balance_cents,
      difference_cents: later.opening_balance_cents - earlier.closing_balance_cents,
    });
  }
  return out;
}
