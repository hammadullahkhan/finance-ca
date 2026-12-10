/**
 * Transfer detection (doc 03 "Transfers").
 *
 * Pairs a money-out row in one account with a money-in row of the same size in
 * ANOTHER of the user's accounts within a few days, so the move is not counted
 * as spending (the classic case: paying the card from chequing).
 *
 * Safeguards against false pairs:
 *   - at least one side must look like a transfer: a transfer category from a
 *     rule, or transfer wording in the bank description;
 *   - the match must be unique in both directions; ambiguous candidates are
 *     left alone and counted, never guessed.
 */
import { daysBetween } from '../ingest/dates.js';
import type { DB } from '../store/db.js';

/** Matching window in days. A setting, not a money figure. */
export const TRANSFER_WINDOW_DAYS = 3;
const TRANSFER_WORDING = /\bPAYMENT\b|\bTRANSFER\b|\bTFR\b|\bXFER\b|E-?TRANSFER|\bTHANK YOU\b/i;

interface Row {
  id: string;
  account_id: string;
  kind: string;
  txn_date: string;
  amount_cents: number;
  raw_description: string;
  category: string | null;
  is_transfer: number;
}

export interface TransferReport {
  paired: number;
  ambiguous: number;
}

export function detectTransfers(db: DB): TransferReport {
  const rows = db
    .prepare(
      `SELECT t.id, t.account_id, a.kind, t.txn_date, t.amount_cents, t.raw_description, t.category, t.is_transfer
       FROM transactions t JOIN accounts a ON a.account_id = t.account_id
       WHERE t.transfer_pair_id IS NULL AND t.amount_cents <> 0`,
    )
    .all() as Row[];

  const looksLikeTransfer = (r: Row): boolean => r.is_transfer === 1 || TRANSFER_WORDING.test(r.raw_description);
  const byMagnitude = new Map<number, { out: Row[]; in: Row[] }>();
  for (const r of rows) {
    const key = Math.abs(r.amount_cents);
    const g = byMagnitude.get(key) ?? { out: [], in: [] };
    (r.amount_cents < 0 ? g.out : g.in).push(r);
    byMagnitude.set(key, g);
  }

  const fits = (o: Row, i: Row): boolean =>
    o.account_id !== i.account_id &&
    Math.abs(daysBetween(o.txn_date, i.txn_date)) <= TRANSFER_WINDOW_DAYS &&
    (looksLikeTransfer(o) || looksLikeTransfer(i));

  const pairs: [Row, Row][] = [];
  let ambiguous = 0;
  for (const g of byMagnitude.values()) {
    for (const o of g.out) {
      const forO = g.in.filter((i) => fits(o, i));
      if (forO.length === 0) continue;
      const only = forO[0];
      if (forO.length > 1 || !only || g.out.filter((o2) => fits(o2, only)).length > 1) {
        ambiguous++;
        continue;
      }
      pairs.push([o, only]);
    }
  }

  const update = db.prepare(
    `UPDATE transactions SET is_transfer = 1, transfer_pair_id = ?, transfer_source = 'paired',
       category = COALESCE(category, ?),
       category_source = CASE WHEN category IS NULL THEN 'transfer:paired' ELSE category_source END
     WHERE id = ?`,
  );
  db.transaction(() => {
    for (const [o, i] of pairs) {
      const cat = o.kind === 'credit_card' || i.kind === 'credit_card' ? 'Credit Card Payment' : 'Transfers';
      update.run(i.id, cat, o.id);
      update.run(o.id, cat, i.id);
    }
  })();
  return { paired: pairs.length, ambiguous };
}
