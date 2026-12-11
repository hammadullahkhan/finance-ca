/**
 * RBC, Scotiabank, BMO, CIBC and Tangerine CSV exports (doc 04 §3, tasks 4.3 and 4.5;
 * Tangerine chequing was post-v1).
 *
 * Format status: PROVISIONAL. Every layout below is from memory of these
 * banks' exports, not from a real file. Confirm each against a real export
 * (a few lines with amounts and merchants changed) and correct the layout;
 * bump the parser version and update the golden files when one changes.
 */
import type { AccountKind } from '../../types.js';
import { mappedCsvParser, type Layout } from './shared/mapped-csv.js';

const cardOrBank = (v: string): AccountKind | undefined => {
  if (/visa|master\s*card|amex|credit/i.test(v)) return 'credit_card';
  if (/saving/i.test(v)) return 'savings';
  if (/chequ|checking/i.test(v)) return 'chequing';
  return undefined;
};

const CARD_NAME = /visa|mastercard|amex|credit|card/i;
const BANK_NAME = /cheq|chequing|checking|savings/i;

// RBC: one header for every account type; "Account Type" says which.
// "Account Type","Account Number","Transaction Date","Cheque Number","Description 1","Description 2","CAD$","USD$"
const RBC: Layout = {
  institution: 'RBC',
  headers: { account_type: ['Account Type'], account: ['Account Number'], date: ['Transaction Date'], description: ['Description 1'], amount: ['CAD$'] },
  descriptionExtra: ['Description 2'],
  foreignAmount: { header: 'USD$', currency: 'USD' },
  dateFormat: 'mdy',
  amountSign: 'as_is',
  kindFromType: cardOrBank,
};

// Scotiabank (headerless). Bank: date,amount,-,type,description. Card: date,description,amount.
const SCOTIA_BANK: Layout = {
  institution: 'Scotiabank',
  positions: { date: 0, amount: 1, description: [3, 4] },
  columnCount: 5,
  rowCheck: (c) => (c[2] ?? '').trim() === '-',
  dateFormat: 'mdy',
  amountSign: 'as_is',
  impliedKind: () => 'chequing',
};
const SCOTIA_CARD: Layout = {
  institution: 'Scotiabank',
  positions: { date: 0, amount: 2, description: [1] },
  columnCount: 3,
  dateFormat: 'mdy',
  amountSign: 'as_is',
  impliedKind: () => 'credit_card',
};

// BMO bank: preamble line, then
// First Bank Card,Transaction Type,Date Posted, Transaction Amount,Description   (dates YYYYMMDD, signed amounts)
const BMO_BANK: Layout = {
  institution: 'BMO',
  preambleUntil: /First Bank Card/i,
  headers: { account: ['First Bank Card'], type: ['Transaction Type'], date: ['Date Posted'], amount: ['Transaction Amount'], description: ['Description'] },
  dateFormat: 'compact',
  amountSign: 'as_is',
  impliedKind: () => 'chequing',
};
// BMO card: Item #,Card #,Transaction Date,Posting Date,Transaction Amount,Description   (charges positive)
const BMO_CARD: Layout = {
  institution: 'BMO',
  preambleUntil: /Item #/i,
  headers: { account: ['Card #'], date: ['Transaction Date'], posted: ['Posting Date'], amount: ['Transaction Amount'], description: ['Description'] },
  dateFormat: 'compact',
  amountSign: 'charge_positive',
  impliedKind: () => 'credit_card',
};

// CIBC (headerless, ISO dates, unsigned debit/credit). Card adds the masked card number.
const CIBC_BANK: Layout = {
  institution: 'CIBC',
  positions: { date: 0, debit: 2, credit: 3, description: [1] },
  columnCount: 4,
  dateFormat: 'iso',
  amountSign: 'as_is',
  impliedKind: () => 'chequing',
};
const CIBC_CARD: Layout = {
  institution: 'CIBC',
  positions: { date: 0, debit: 2, credit: 3, account: 4, description: [1] },
  columnCount: 5,
  dateFormat: 'iso',
  amountSign: 'as_is',
  impliedKind: () => 'credit_card',
  // The fifth column is the card number. A money amount there ("657.24") is a TD card export's balance,
  // whose date,description,debit,credit,balance shape is otherwise this one once Excel rewrites its dates as ISO.
  rowCheck: (c) => !/^\(?-?\$?[\d, ]*[.,]\d{1,2}\)?-?$/.test((c[4] ?? '').trim()),
};

// Tangerine chequing: Transaction date,Transaction,Name,Memo,Amount   (signed amounts; Transaction is DEBIT/CREDIT/OTHER).
// No account number or account type in the file: every file is read as chequing, and a savings export would be too.
const TANGERINE: Layout = {
  institution: 'Tangerine',
  headers: { date: ['Transaction date'], description: ['Name'], amount: ['Amount'] },
  descriptionExtra: ['Memo'],
  dateFormat: 'mdy',
  amountSign: 'as_is',
  impliedKind: () => 'chequing',
};

export const rbcChequingCsv = mappedCsvParser({ id: 'rbc-chequing-csv', version: 1, format: 'chequing_csv', kinds: ['chequing', 'savings'], layout: RBC, filenameHint: BANK_NAME });
export const rbcCreditCardCsv = mappedCsvParser({ id: 'rbc-credit-card-csv', version: 1, format: 'credit_card_csv', kinds: ['credit_card'], layout: RBC, filenameHint: CARD_NAME });
export const scotiaChequingCsv = mappedCsvParser({ id: 'scotiabank-chequing-csv', version: 1, format: 'chequing_csv', kinds: ['chequing'], layout: SCOTIA_BANK, filenameHint: BANK_NAME });
export const scotiaCreditCardCsv = mappedCsvParser({ id: 'scotiabank-credit-card-csv', version: 1, format: 'credit_card_csv', kinds: ['credit_card'], layout: SCOTIA_CARD, filenameHint: CARD_NAME });
export const bmoChequingCsv = mappedCsvParser({ id: 'bmo-chequing-csv', version: 1, format: 'chequing_csv', kinds: ['chequing'], layout: BMO_BANK, filenameHint: BANK_NAME });
export const bmoCreditCardCsv = mappedCsvParser({ id: 'bmo-credit-card-csv', version: 1, format: 'credit_card_csv', kinds: ['credit_card'], layout: BMO_CARD, filenameHint: CARD_NAME });
export const cibcChequingCsv = mappedCsvParser({ id: 'cibc-chequing-csv', version: 1, format: 'chequing_csv', kinds: ['chequing'], layout: CIBC_BANK, filenameHint: BANK_NAME });
export const tangerineChequingCsv = mappedCsvParser({ id: 'tangerine-chequing-csv', version: 1, format: 'chequing_csv', kinds: ['chequing'], layout: TANGERINE, filenameHint: BANK_NAME });
export const cibcCreditCardCsv = mappedCsvParser({ id: 'cibc-credit-card-csv', version: 1, format: 'credit_card_csv', kinds: ['credit_card'], layout: CIBC_CARD, filenameHint: CARD_NAME });

export const BANK_CSV_PARSERS = [
  rbcChequingCsv,
  rbcCreditCardCsv,
  scotiaChequingCsv,
  scotiaCreditCardCsv,
  bmoChequingCsv,
  bmoCreditCardCsv,
  cibcChequingCsv,
  cibcCreditCardCsv,
  tangerineChequingCsv,
] as const;
