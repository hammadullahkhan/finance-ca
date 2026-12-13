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
 *   - a row a rule put in a spending or income category is never paired: a
 *     purchase does not become a transfer because a friend e-transferred the
 *     same amount that week. Nor is money out of a credit card, unless its own
 *     wording or category says transfer (a cash advance or balance transfer);
 *   - the match must be unique in both directions, or be several equal moves
 *     between the same two accounts with as many rows on each side (two card
 *     payments of one amount in three days): every one is then a transfer
 *     whichever is matched to which, so they pair in date order. Any other
 *     ambiguous candidate is left alone and counted, never guessed (no "same
 *     bank" or "nearest date" tie-break: an unpaired transfer is still excluded
 *     from spending by its rule, while a wrong pair would be a false statement).
 *
 *   - an e-transfer never pairs with TD's line for a move between two of its
 *     own accounts (TFR-TO, TFR-FR): that line always has its own other half.
 *
 * Pairing is recomputed over ALL rows on every run (earlier pairs are undone
 * first), so the result depends only on the data, never on the order the
 * statements were ingested in.
 */
import { E_TRANSFER } from '../analysis/accounts-not-on-file.js';
import { daysBetween } from '../ingest/dates.js';
import type { DB } from '../store/db.js';

/** Matching window in days. A setting, not a money figure. */
export const TRANSFER_WINDOW_DAYS = 3;
const TRANSFER_WORDING = /\bPAYMENT\b|\bTRANSFER\b|\bTFR\b|\bXFER\b|E-?TRANSFER|\bTHANK YOU\b/i;

/** TD's own line for a move between two of its accounts: never the other half of an e-transfer. */
const INTERNAL = /(^|[^-\w])TFR-(TO|FR)\b/i;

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

/**
 * Undo every pair the detector made, restoring what the category rules alone
 * say: a rule that put the row in a transfer category marks it a transfer
 * (transfer_source = its category_source, as the categorizer does); a category
 * the detector filled in goes.
 */
function undoPairs(db: DB): void {
  db.prepare(
    `UPDATE transactions SET
       transfer_pair_id = NULL,
       category = CASE WHEN category_source = 'transfer:paired' THEN NULL ELSE category END,
       is_transfer = CASE WHEN category_source <> 'transfer:paired' AND category IN (SELECT name FROM categories WHERE is_transfer = 1) THEN 1 ELSE 0 END,
       transfer_source = CASE WHEN category_source <> 'transfer:paired' AND category IN (SELECT name FROM categories WHERE is_transfer = 1) THEN category_source ELSE NULL END,
       category_source = CASE WHEN category_source = 'transfer:paired' THEN NULL ELSE category_source END
     WHERE transfer_source = 'paired'`,
  ).run();
}

export function detectTransfers(db: DB): TransferReport {
  return db.transaction(() => {
    undoPairs(db);
    return pairAll(db);
  }).immediate();
}

function pairAll(db: DB): TransferReport {
  const rows = db
    .prepare(
      `SELECT t.id, t.account_id, a.kind, t.txn_date, t.amount_cents, t.raw_description, t.category, t.is_transfer
       FROM transactions t JOIN accounts a ON a.account_id = t.account_id
       WHERE t.amount_cents <> 0`,
    )
    .all() as Row[];

  const looksLikeTransfer = (r: Row): boolean => r.is_transfer === 1 || TRANSFER_WORDING.test(r.raw_description);
  // undoPairs() ran first, so a category here came from a rule.
  const canPair = (r: Row): boolean =>
    (r.category === null || r.is_transfer === 1) && (r.kind !== 'credit_card' || r.amount_cents > 0 || looksLikeTransfer(r));
  const byMagnitude = new Map<number, { out: Row[]; in: Row[] }>();
  for (const r of rows) {
    if (!canPair(r)) continue;
    const key = Math.abs(r.amount_cents);
    const g = byMagnitude.get(key) ?? { out: [], in: [] };
    (r.amount_cents < 0 ? g.out : g.in).push(r);
    byMagnitude.set(key, g);
  }

  const eAndInternal = (a: string, b: string): boolean => E_TRANSFER.test(a) && INTERNAL.test(b);
  const fits = (o: Row, i: Row): boolean =>
    o.account_id !== i.account_id &&
    !eAndInternal(o.raw_description, i.raw_description) &&
    !eAndInternal(i.raw_description, o.raw_description) &&
    Math.abs(daysBetween(o.txn_date, i.txn_date)) <= TRANSFER_WINDOW_DAYS &&
    (looksLikeTransfer(o) || looksLikeTransfer(i));

  const pairs: [Row, Row][] = [];
  let ambiguous = 0;
  const inOrder = (a: Row, b: Row): number => a.txn_date.localeCompare(b.txn_date) || (a.id < b.id ? -1 : 1);
  for (const g of byMagnitude.values()) {
    const seen = new Set<Row>();
    for (const start of g.out) {
      if (seen.has(start)) continue;
      // Every row reachable through candidates: one of each is the unique match.
      const outs = new Set([start]);
      const ins = new Set<Row>();
      for (const o of outs) {
        seen.add(o);
        for (const i of g.in) {
          if (ins.has(i) || !fits(o, i)) continue;
          ins.add(i);
          for (const o2 of g.out) if (fits(o2, i)) outs.add(o2);
        }
      }
      if (ins.size === 0) continue;
      const os = [...outs].sort(inOrder);
      const is = [...ins].sort(inOrder);
      const matched = os.flatMap((o, k): [Row, Row][] => {
        const i = is[k];
        return i && fits(o, i) && o.account_id === start.account_id && i.account_id === is[0]?.account_id ? [[o, i]] : [];
      });
      if (os.length === is.length && matched.length === os.length) pairs.push(...matched);
      else ambiguous += os.length;
    }
  }

  const update = db.prepare(
    `UPDATE transactions SET is_transfer = 1, transfer_pair_id = ?, transfer_source = 'paired',
       category = COALESCE(category, ?),
       category_source = CASE WHEN category IS NULL THEN 'transfer:paired' ELSE category_source END
     WHERE id = ?`,
  );
  for (const [o, i] of pairs) {
    const cat = o.kind === 'credit_card' || i.kind === 'credit_card' ? 'Credit Card Payment' : 'Transfers';
    update.run(i.id, cat, o.id);
    update.run(o.id, cat, i.id);
  }
  return { paired: pairs.length, ambiguous };
}
