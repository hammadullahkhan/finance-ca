/**
 * Money that moved to or from accounts that are not stored (doc 02
 * `get_coverage_gaps`, `get_net_worth`): card payments and transfers with no
 * matching row in another account, and loan and mortgage payments. Without
 * this, a net worth that leaves out a loan, or spending that leaves out a
 * card's purchases, looks complete.
 *
 * Reported from the rows alone: it says what was seen, never what is owed.
 */
import { addMonths } from '../ingest/dates.js';
import type { DB } from '../store/db.js';

export type OffFileKind = 'card_payment' | 'transfer' | 'investment' | 'loan' | 'mortgage';

export interface OffFileMovement {
  kind: OffFileKind;
  /** The bank's wording, normalized. null when shop names are redacted. */
  description: string | null;
  money_out_cents: number;
  money_in_cents: number;
  txn_count: number;
  first_date: string;
  last_date: string;
  /**
   * Stored accounts this may already be; empty means none is stored. Loans and investments: those of that kind, since
   * a payment line names no account the server can match, less any whose own payments print its last 4 digits. A card
   * payment leaving a bank account: the stored cards of the bank it names with no statement for a day of these
   * payments, so the card is on file and only that statement is missing. One received by a card: the stored bank
   * accounts and lines of credit with no statement for such a day.
   */
  possible_accounts?: string[];
}

const POSSIBLE: Partial<Record<OffFileKind, readonly string[]>> = {
  loan: ['loan', 'line_of_credit'],
  investment: ['rrsp', 'tfsa', 'resp', 'fhsa', 'non_registered'],
};

const LOOKBACK_MONTHS = 12;
const MORTGAGE = /\bMTG\b|\bMORTGAGE\b|\bHYPOTH/i;
const LOAN = /\bLN PYMT\b|\bLOANS?\b|\bPR[EÊ]T\b/i;
/** A payment to a card, whatever category a rule gave it; TD prints one to its own card as "TFR-TO C/C". */
const CARD = /\bTFR-TO C\/C\b|\bCIBC CPD\b|\bAMEX\b/i;
/** Which stored cards a payment line can mean: the payer's own bank, or the issuer it names. */
const CARD_OF: readonly [RegExp, string | null][] = [
  [/\bTFR-TO C\/C\b/i, null],
  [/\bCIBC CPD\b/i, 'CIBC'],
  [/\bAMEX\b/i, 'Other'],
];
/** Sent to or received from a person: no account of the user's is missing. */
export const E_TRANSFER = /\bE-?TFR\b|\bE-?TRANSFER\b|\bVIREMENT INTERAC\b/i;

export function movementsOffFile(db: DB, asOf: string, hideText: (category: string | null) => boolean): OffFileMovement[] {
  const accounts = db.prepare(`SELECT account_id, kind, mask FROM accounts ORDER BY account_id`).all() as { account_id: string; kind: string; mask: string | null }[];
  const hasMortgage = accounts.some((a) => a.kind === 'mortgage');
  const masks = new Set(accounts.flatMap((a) => (a.mask === null ? [] : [a.mask])));
  const noStatement = `NOT EXISTS (SELECT 1 FROM ingest_batches b WHERE b.account_id = c.account_id AND b.period_from <= ? AND b.period_to >= ?) ORDER BY c.account_id`;
  const cardsWithoutStatement = db.prepare(
    `SELECT c.account_id FROM accounts c JOIN accounts payer ON payer.account_id = ?
     WHERE c.kind = 'credit_card' AND c.account_id <> payer.account_id AND c.institution = COALESCE(?, payer.institution) AND ${noStatement}`,
  ).pluck();
  const payersWithoutStatement = db.prepare(`SELECT c.account_id FROM accounts c WHERE c.kind IN ('chequing', 'savings', 'line_of_credit') AND ${noStatement}`).pluck();
  const cards = new Set(accounts.filter((a) => a.kind === 'credit_card').map((a) => a.account_id));
  const rows = db
    .prepare(
      `SELECT account_id, txn_date, amount_cents, raw_description, COALESCE(merchant, raw_description) AS name, category, is_transfer
       FROM transactions WHERE txn_date > ? AND txn_date <= ? AND transfer_pair_id IS NULL ORDER BY txn_date, id`,
    )
    .all(addMonths(asOf, -LOOKBACK_MONTHS), asOf) as { account_id: string; txn_date: string; amount_cents: number; raw_description: string; name: string; category: string | null; is_transfer: number }[];

  const lastFour = (name: string): string | undefined => /…(\d{4})$/.exec(name)?.[1];
  // "LN PYMT …1234" from this account: loan 1234 has a line of its own, so a line that names none is another loan.
  const named = new Set(rows.flatMap((r) => (lastFour(r.name) === undefined ? [] : [`${r.account_id}|${String(lastFour(r.name))}`])));

  const groups = new Map<string, OffFileMovement>();
  for (const r of rows) {
    const kind = ((): OffFileKind | null => {
      if (r.is_transfer === 1) {
        if (E_TRANSFER.test(r.raw_description)) return null;
        return r.category === 'Credit Card Payment' || CARD.test(r.raw_description) ? 'card_payment' : r.category === 'Investments' ? 'investment' : 'transfer';
      }
      if (r.amount_cents > 0) return null;
      if (MORTGAGE.test(r.raw_description)) return hasMortgage ? null : 'mortgage';
      return LOAN.test(r.raw_description) ? 'loan' : null;
    })();
    if (kind === null) continue;
    // "TFR-TO …1234": that account is on file, only its statement for the day is not.
    const last4 = lastFour(r.name);
    if (last4 !== undefined && masks.has(last4)) continue;
    const description = hideText(r.category) ? null : r.name;
    const key = JSON.stringify([kind, description]);
    const kinds = POSSIBLE[kind];
    // An account whose last 4 differ from the ones the line prints is another account.
    const possible = ((): string[] | undefined => {
      if (kinds) return accounts.filter((a) => kinds.includes(a.kind) && (a.mask === null || (last4 === undefined && !named.has(`${r.account_id}|${a.mask}`)))).map((a) => a.account_id);
      if (kind !== 'card_payment') return undefined;
      if (r.amount_cents > 0) return cards.has(r.account_id) ? (payersWithoutStatement.all(r.txn_date, r.txn_date) as string[]) : undefined;
      const issuer = CARD_OF.find(([re]) => re.test(r.raw_description));
      return issuer ? (cardsWithoutStatement.all(r.account_id, issuer[1], r.txn_date, r.txn_date) as string[]) : undefined;
    })();
    const g = groups.get(key) ?? {
      kind,
      description,
      money_out_cents: 0,
      money_in_cents: 0,
      txn_count: 0,
      first_date: r.txn_date,
      last_date: r.txn_date,
    };
    if (r.amount_cents < 0) g.money_out_cents += r.amount_cents;
    else g.money_in_cents += r.amount_cents;
    if (possible) g.possible_accounts = [...new Set([...(g.possible_accounts ?? []), ...possible])].sort();
    g.txn_count++;
    g.last_date = r.txn_date;
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => a.money_out_cents - a.money_in_cents - (b.money_out_cents - b.money_in_cents) || a.kind.localeCompare(b.kind));
}
