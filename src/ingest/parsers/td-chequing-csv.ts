/**
 * TD chequing CSV export (doc 04 §3.1).
 *
 * Format status: PROVISIONAL — written to the format documented from memory.
 * Confirm against a real export, then remove this note.
 */
import type { StatementParser } from '../types.js';
import { detectShape, parseDebitCreditBalanceCsv } from './shared/debit-credit-balance-csv.js';

const CARD_HINT = /visa|mastercard|amex|credit|card/i;
const DEPOSIT_HINT = /cheq|chequing|checking|savings/i;

export const tdChequingCsv: StatementParser = {
  id: 'td-chequing-csv',
  version: 1,
  institution: 'TD',
  format: 'chequing_csv',

  detect(input) {
    const shape = detectShape(input);
    if (shape.confidence === 0) return shape;
    // Card and chequing exports share this shape; the balance column tells them apart, else the filename hints.
    if (shape.balance !== null) return shape.balance === 'asset' ? { confidence: 0.95, reason: `${shape.reason}; the balance falls with each debit, as a bank account’s does` } : { confidence: 0.2, reason: `${shape.reason}; the balance rises with each debit, so this is a card` };
    if (CARD_HINT.test(input.filename)) return { confidence: 0.35, reason: `${shape.reason}; filename suggests a card` };
    if (DEPOSIT_HINT.test(input.filename)) return { confidence: 0.9, reason: `${shape.reason}; filename suggests chequing` };
    return shape;
  },

  parse(input) {
    return parseDebitCreditBalanceCsv(input, { institution: 'TD', kind: 'chequing', balanceConvention: 'asset' });
  },
};
