/**
 * Back-to-back files whose dates overlap (doc 02 "Period overlap").
 *
 * A credit card download is cut by posting date (the statement cycle) but
 * lists the purchase date: a purchase of the 2nd posted on the 5th is in the
 * NEXT file. Two consecutive files then share a few dates and no transactions,
 * which the whole-day comparison reads as a mismatch. The balances settle it:
 * when one file closes on exactly the balance the other opens with, and both
 * add up, every transaction is in one file or the other and never in both.
 */
import type { BatchRow } from '../store/repositories/batches.js';
import type { DB } from '../store/db.js';
import { daysBetween } from './dates.js';
import { sumCents } from '../money.js';
import type { ParseResult } from './types.js';

/** Longest purchase-to-posting delay accepted between two consecutive files, in days. */
export const MAX_CYCLE_OVERLAP_DAYS = 10;

interface Side {
  from: string;
  to: string;
  opening: number;
  closing: number;
}

const follows = (earlier: Side, later: Side): boolean =>
  earlier.closing === later.opening &&
  earlier.from < later.from &&
  earlier.to < later.to &&
  daysBetween(later.from, earlier.to) <= MAX_CYCLE_OVERLAP_DAYS;

/** True when `parsed` directly precedes or follows every batch it overlaps. */
export function continuesStoredBatches(db: DB, parsed: ParseResult, batches: readonly BatchRow[]): boolean {
  const { period, openingBalanceCents: opening, closingBalanceCents: closing } = parsed;
  if (!period || opening === null || closing === null || parsed.failedRows.length > 0) return false;
  if (opening + sumCents(parsed.rows.map((r) => r.amountCents)) !== closing) return false;
  const file: Side = { ...period, opening, closing };

  return batches.every((b) => {
    if (b.balance_reconciles !== 1 || b.rows_failed > 0) return false;
    if (b.period_from === null || b.period_to === null || b.opening_balance_cents === null || b.closing_balance_cents === null) return false;
    const stored: Side = { from: b.period_from, to: b.period_to, opening: b.opening_balance_cents, closing: b.closing_balance_cents };
    const after = follows(stored, file);
    if (!after && !follows(file, stored)) return false;

    // Equal balances can be a coincidence: a card paid in full closes and opens at zero, and shared rows may cancel
    // out. Then the shared days would hold the same rows twice, so same-day same-amount rows decide.
    const from = after ? file.from : stored.from;
    const to = after ? stored.to : file.to;
    const inFile = parsed.rows.filter((r) => r.txnDate >= from && r.txnDate <= to).map((r) => `${r.txnDate}|${String(r.amountCents)}`);
    const inBatch = new Set(
      (db.prepare(`SELECT txn_date AS d, amount_cents AS c FROM transactions WHERE batch_id = ? AND txn_date BETWEEN ? AND ?`).all(b.batch_id, from, to) as { d: string; c: number }[]).map(
        (r) => `${r.d}|${String(r.c)}`,
      ),
    );
    const shared = inFile.filter((k) => inBatch.has(k)).length;
    if ((after ? file.opening : file.closing) === 0) return shared === 0;
    if (shared < inFile.length) return true;
    // Every row on the shared days looks like a stored one: the same coffee bought twice on the day the files were
    // cut, or rows both files hold. Were they in both, the later file would open with the balance before them, not the
    // earlier one's closing balance, unless they add up to nothing (then nothing is proved and they count as shared).
    return inFile.length > 0 && sumCents(parsed.rows.filter((r) => r.txnDate >= from && r.txnDate <= to).map((r) => r.amountCents)) !== 0;
  });
}
