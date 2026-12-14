/**
 * What a row of money in is, by its category (doc 02 `get_cash_flow`,
 * `get_income_and_tax_summary`). Money in is not all income: a store refund
 * undoes a purchase, a tax refund returns tax, card rewards are a rebate.
 */
import { DEFAULT_CATEGORIES } from '../categorize/default-categories.js';
import { DEFAULT_RULES } from '../categorize/default-rules.js';
import type { DB } from '../store/db.js';

export type InflowKind =
  | 'pay'
  | 'benefits'
  | 'other_income'
  /** In the parent category "Income" itself: income of no stated type. */
  | 'income_unsplit'
  | 'interest'
  | 'refunds_and_rewards'
  | 'income_tax'
  | 'spending'
  | 'uncategorized'
  | 'transfer';

/** Kinds where money in gives back money that went out, rather than adding income. */
export const REFUND_KINDS: ReadonlySet<InflowKind> = new Set(['refunds_and_rewards', 'income_tax', 'spending']);

const DEFAULT_NAMES = new Set(DEFAULT_CATEGORIES.map((c) => c.name));
const INCOME_LEAVES: Readonly<Record<string, InflowKind>> = { Payroll: 'pay', Benefits: 'benefits', Refunds: 'refunds_and_rewards' };

/**
 * SQL, over transactions `t`: 1 for money in on a credit card that is not worded as a payment. Nobody is paid on a
 * card, so without a category it is a purchase coming back (a return, a chargeback), never income.
 */
export const CARD_CREDIT_SQL = `(t.amount_cents > 0 AND t.account_id IN (SELECT account_id FROM accounts WHERE kind = 'credit_card')
  AND upper(t.raw_description) NOT LIKE '%PAYMENT%' AND upper(t.raw_description) NOT LIKE '%PAIEMENT%' AND upper(t.raw_description) NOT LIKE '%PYMT%')`;

/**
 * Classifies by category name, and a row with none by whether it is a card credit (CARD_CREDIT_SQL). A category the user made outside the Income
 * tree is a spending category when money ever went out under it; one that only
 * ever received money ("Salary") is income.
 */
export function inflowClassifier(db: DB): (category: string | null, cardCredit: number) => InflowKind {
  const rows = db
    .prepare(
      `SELECT c.name, c.parent, c.is_transfer, EXISTS (SELECT 1 FROM transactions t WHERE t.category = c.name AND t.amount_cents < 0) AS has_out
       FROM categories c`,
    )
    .all() as { name: string; parent: string | null; is_transfer: number; has_out: number }[];
  const kinds = new Map<string, InflowKind>(
    rows.map((r) => {
      const kind = ((): InflowKind => {
        if (r.is_transfer === 1) return 'transfer';
        if (r.name === 'Income') return 'income_unsplit';
        if (r.parent === 'Income') return INCOME_LEAVES[r.name] ?? 'other_income';
        if (r.name === 'Interest') return 'interest';
        if (r.name === 'Income Tax') return 'income_tax';
        if (r.name === 'Uncategorized') return 'uncategorized';
        return DEFAULT_NAMES.has(r.name) || r.has_out === 1 ? 'spending' : 'other_income';
      })();
      return [r.name, kind];
    }),
  );
  return (category, cardCredit) => {
    const kind = category === null ? 'uncategorized' : (kinds.get(category) ?? 'uncategorized');
    return kind === 'uncategorized' && cardCredit === 1 ? 'spending' : kind;
  };
}

const shipped = (id: string): RegExp => {
  const rule = DEFAULT_RULES.find((r) => r.rule_id === id);
  if (!rule) throw new Error(`default rule ${id} is missing`);
  return new RegExp(rule.pattern, 'i');
};
const PAY_WORDING = shipped('d_kw_payroll');
const BENEFIT_WORDING = shipped('d_kw_benefits');
const TAX_WORDING = shipped('d_kw_income_tax');
const REWARD_WORDING = shipped('d_kw_rewards');

/** Income filed under "Income" itself has no stated type; when the bank's wording says pay or benefits, that is its type. */
export function unsplitIncomeKind(description: string): InflowKind {
  if (wordedAs(description) !== null) return 'income_unsplit';
  return BENEFIT_WORDING.test(description) ? 'benefits' : PAY_WORDING.test(description) ? 'pay' : 'income_unsplit';
}

/** The category the shipped rules give this wording, for the two kinds often filed under Income by mistake. */
export function wordedAs(description: string): 'Income Tax' | 'Refunds' | null {
  return TAX_WORDING.test(description) ? 'Income Tax' : REWARD_WORDING.test(description) ? 'Refunds' : null;
}
