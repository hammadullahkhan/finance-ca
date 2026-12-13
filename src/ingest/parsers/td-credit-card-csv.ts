/**
 * TD credit card (Visa) CSV export.
 *
 * Same headerless shape as TD chequing (date, description, debit, credit,
 * balance). Debit = purchase (money out, negative); credit = payment or
 * refund (positive). The balance column is the amount OWING, so it is negated:
 * a card balance is a liability and liabilities are negative (doc 04 §2).
 *
 * Format status: checked 2026-12-13 against real TD card downloads: every row
 * read, running balance unbroken.
 */
import type { StatementParser } from '../types.js';
import { detectShape, parseDebitCreditBalanceCsv } from './shared/debit-credit-balance-csv.js';

const CARD_HINT = /visa|mastercard|amex|credit|card/i;
const DEPOSIT_HINT = /cheq|chequing|checking|savings/i;

export const tdCreditCardCsv: StatementParser = {
  id: 'td-credit-card-csv',
  version: 1,
  institution: 'TD',
  format: 'credit_card_csv',

  detect(input) {
    const shape = detectShape(input);
    if (shape.confidence === 0) return shape;
    if (shape.balance !== null) return shape.balance === 'owed' ? { confidence: 0.95, reason: `${shape.reason}; the balance rises with each debit, as a card’s does` } : { confidence: 0.2, reason: `${shape.reason}; the balance falls with each debit, so this is not a card` };
    if (CARD_HINT.test(input.filename)) return { confidence: 0.9, reason: `${shape.reason}; filename suggests a card` };
    if (DEPOSIT_HINT.test(input.filename)) return { confidence: 0.35, reason: `${shape.reason}; filename suggests chequing` };
    return shape;
  },

  parse(input) {
    return parseDebitCreditBalanceCsv(input, { institution: 'TD', kind: 'credit_card', balanceConvention: 'owed' });
  },
};
