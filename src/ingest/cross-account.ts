/**
 * The same account downloaded in two formats (a CSV with no account number and
 * an OFX with its last 4 digits) becomes two accounts, and natural keys differ
 * between formats (descriptions are printed differently), so per-account
 * deduplication cannot catch it: every row would count twice. This compares a
 * file's new rows with every other account's stored rows by sign, amount and
 * date (within a few days: a CSV may give the transaction date, an OFX the
 * posting date). Transfers between the user's own accounts have opposite signs
 * and never match.
 */
import type { DB } from '../store/db.js';
import { addDays, toDayNumber } from './dates.js';

export const MATCH_WINDOW_DAYS = 3; // not-a-figure: days of date tolerance, not money
/** At least this many rows, and at least half of the file's new rows, must match one account. */
export const MIN_MATCHING_ROWS = 3; // not-a-figure: a row count, not money

export interface AccountMatch {
  other_account_id: string;
  compared_rows: number;
  matching_rows: number;
}

export function findMatchingAccount(db: DB, accountId: string, rows: readonly { txnDate: string; amountCents: number }[]): AccountMatch | null {
  if (rows.length < MIN_MATCHING_ROWS) return null;
  const dates = rows.map((r) => r.txnDate).sort();
  const from = addDays(dates[0] ?? '', -MATCH_WINDOW_DAYS);
  const to = addDays(dates[dates.length - 1] ?? '', MATCH_WINDOW_DAYS);
  const stored = db
    .prepare(`SELECT account_id, txn_date, amount_cents FROM transactions WHERE account_id != ? AND txn_date BETWEEN ? AND ? ORDER BY txn_date`)
    .all(accountId, from, to) as { account_id: string; txn_date: string; amount_cents: number }[];

  // account -> amount -> stored day numbers (each can match one file row)
  const byAccount = new Map<string, Map<number, { day: number; used: boolean }[]>>();
  for (const s of stored) {
    let amounts = byAccount.get(s.account_id);
    if (!amounts) byAccount.set(s.account_id, (amounts = new Map()));
    const list = amounts.get(s.amount_cents) ?? [];
    list.push({ day: toDayNumber(s.txn_date), used: false });
    amounts.set(s.amount_cents, list);
  }

  let best: AccountMatch | null = null;
  const sorted = [...rows].sort((a, b) => (a.txnDate < b.txnDate ? -1 : a.txnDate > b.txnDate ? 1 : 0));
  for (const [other, amounts] of byAccount) {
    let matching = 0;
    for (const r of sorted) {
      const day = toDayNumber(r.txnDate);
      const slot = amounts.get(r.amountCents)?.find((c) => !c.used && Math.abs(c.day - day) <= MATCH_WINDOW_DAYS);
      if (slot) {
        slot.used = true;
        matching++;
      }
    }
    if (matching >= MIN_MATCHING_ROWS && matching * 2 >= rows.length && (!best || matching > best.matching_rows)) {
      best = { other_account_id: other, compared_rows: rows.length, matching_rows: matching };
    }
  }
  return best;
}
