/**
 * Re-derives merchant, category and the rule-based transfer flag for every
 * transaction from its raw_description (doc 03 principle 1: raw text is never
 * discarded, so derived columns can always be rebuilt).
 *
 * Pairs found by the transfer detector (transfer_source = 'paired') stay
 * transfers; a rule can still change their category.
 */
import type { DB } from '../store/db.js';
import { Categorizer } from './engine.js';

interface Row {
  id: string;
  account_id: string;
  txn_date: string;
  amount_cents: number;
  raw_description: string;
  merchant: string | null;
  category: string | null;
  category_source: string | null;
  is_transfer: number;
  transfer_source: string | null;
}

export interface CategoryChange {
  id: string;
  account_id: string;
  date: string;
  amount_cents: number;
  raw_description: string;
  from: { merchant: string | null; category: string | null; is_transfer: boolean };
  to: { merchant: string | null; category: string | null; is_transfer: boolean };
}

export function recategorizeAll(db: DB, opts: { dryRun: boolean }): CategoryChange[] {
  const cat = Categorizer.load(db);
  const rows = db
    .prepare(
      `SELECT id, account_id, txn_date, amount_cents, raw_description, merchant, category, category_source, is_transfer, transfer_source
       FROM transactions ORDER BY txn_date, id`,
    )
    .all() as Row[];

  const changes: { change: CategoryChange; next: Omit<Row, 'id' | 'account_id' | 'txn_date' | 'amount_cents' | 'raw_description'> }[] = [];
  for (const r of rows) {
    const e = cat.categorize(r.raw_description, r.id);
    const paired = r.transfer_source === 'paired';
    const next = {
      merchant: e.merchant,
      category: e.category ?? (paired ? r.category : null),
      category_source: e.category ? e.category_source : paired ? r.category_source : null,
      is_transfer: paired ? 1 : e.is_transfer,
      transfer_source: paired ? 'paired' : e.transfer_source,
    };
    const same =
      next.merchant === r.merchant &&
      next.category === r.category &&
      next.category_source === r.category_source &&
      next.is_transfer === r.is_transfer &&
      next.transfer_source === r.transfer_source;
    if (same) continue;
    changes.push({
      next,
      change: {
        id: r.id,
        account_id: r.account_id,
        date: r.txn_date,
        amount_cents: r.amount_cents,
        raw_description: r.raw_description,
        from: { merchant: r.merchant, category: r.category, is_transfer: r.is_transfer === 1 },
        to: { merchant: next.merchant, category: next.category, is_transfer: next.is_transfer === 1 },
      },
    });
  }

  if (!opts.dryRun && changes.length > 0) {
    const update = db.prepare(
      `UPDATE transactions SET merchant = ?, category = ?, category_source = ?, is_transfer = ?, transfer_source = ? WHERE id = ?`,
    );
    db.transaction(() => {
      for (const { change, next } of changes) {
        update.run(next.merchant, next.category, next.category_source, next.is_transfer, next.transfer_source, change.id);
      }
    }).immediate();
  }
  return changes.map((c) => c.change);
}
