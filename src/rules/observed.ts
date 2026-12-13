/**
 * Contributions and withdrawals the server can actually see (doc 05 §2.1):
 *   - money in/out of an ingested account of that kind, and
 *   - money leaving/arriving at another account whose description names the
 *     plan ("TFSA", "RRSP"…), unless it is already paired with a row in an
 *     account of that kind (counted once, on the registered side).
 */
import type { DB } from '../store/db.js';

export type PlanKind = 'rrsp' | 'tfsa' | 'fhsa' | 'resp';

export interface Observed {
  transaction_id: string;
  account_id: string;
  date: string;
  type: 'contribution' | 'withdrawal';
  amount_cents: number;
  raw_description: string;
  via: 'registered_account' | 'description';
}

const NAMES: Record<PlanKind, RegExp> = {
  rrsp: /\bRRSP\b|\bRSP\b/i,
  tfsa: /\bTFSA\b/i,
  fhsa: /\bFHSA\b/i,
  resp: /\bRESP\b/i,
};

/** A payment on (or advance of) a loan taken to contribute: the contribution was made when the loan paid in. */
const PLAN_LOAN = /\bLOANS?\b|\bLN PYMT\b|\bPR[EÊ]T\b/i;

export function observedFlows(db: DB, kind: PlanKind, accountIds?: readonly string[]): Observed[] {
  const rows = db
    .prepare(
      `SELECT t.id, t.account_id, a.kind, t.txn_date, t.amount_cents, t.raw_description,
              (SELECT pa.kind FROM transactions p JOIN accounts pa ON pa.account_id = p.account_id WHERE p.id = t.transfer_pair_id) AS pair_kind
       FROM transactions t JOIN accounts a ON a.account_id = t.account_id
       ORDER BY t.txn_date, t.id`,
    )
    .all() as { id: string; account_id: string; kind: string; txn_date: string; amount_cents: number; raw_description: string; pair_kind: string | null }[];

  const out: Observed[] = [];
  for (const r of rows) {
    if (r.amount_cents === 0) continue;
    if (r.kind === kind) {
      if (accountIds && !accountIds.includes(r.account_id)) continue;
      out.push({
        transaction_id: r.id,
        account_id: r.account_id,
        date: r.txn_date,
        type: r.amount_cents > 0 ? 'contribution' : 'withdrawal',
        amount_cents: Math.abs(r.amount_cents),
        raw_description: r.raw_description,
        via: 'registered_account',
      });
    } else if (r.pair_kind !== kind && NAMES[kind].test(r.raw_description) && !PLAN_LOAN.test(r.raw_description)) {
      out.push({
        transaction_id: r.id,
        account_id: r.account_id,
        date: r.txn_date,
        type: r.amount_cents < 0 ? 'contribution' : 'withdrawal',
        amount_cents: Math.abs(r.amount_cents),
        raw_description: r.raw_description,
        via: 'description',
      });
    }
  }
  return out;
}

export const sumOf = (xs: readonly Observed[], type: Observed['type']): number =>
  xs.filter((x) => x.type === type).reduce((s, x) => s + x.amount_cents, 0);
