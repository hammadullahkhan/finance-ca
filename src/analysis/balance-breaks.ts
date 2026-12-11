/**
 * Balance continuity between batches of one account: a batch's opening balance
 * must equal the closing balance of the batch just before it. When it does not,
 * either transactions between the two are missing (a day or a download not
 * ingested) or the later file is another account stored under this id (two
 * exports without account numbers). Reconciliation checks each file on its
 * own and cannot see this; month coverage cannot either, since both months
 * are "covered".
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

export function findBalanceBreaks(db: DB, opts: { from?: string | undefined; to?: string | undefined; accountIds?: readonly string[] | undefined } = {}): BalanceBreak[] {
  const rows = db
    .prepare(
      `SELECT batch_id, account_id, period_from, period_to, opening_balance_cents, closing_balance_cents FROM ingest_batches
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
