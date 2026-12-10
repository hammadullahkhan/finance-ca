/** Shared domain types. Money fields are integer cents (src/money.ts). */

export const INSTITUTIONS = ['TD', 'RBC', 'BMO', 'Scotiabank', 'CIBC', 'Tangerine', 'Other'] as const;
export type Institution = (typeof INSTITUTIONS)[number];

export const ACCOUNT_KINDS = [
  'chequing',
  'savings',
  'credit_card',
  'line_of_credit',
  'mortgage',
  'rrsp',
  'tfsa',
  'resp',
  'fhsa',
  'non_registered',
  'other',
] as const;
export type AccountKind = (typeof ACCOUNT_KINDS)[number];

export const STATEMENT_FORMATS = ['chequing_csv', 'chequing_pdf', 'credit_card_csv', 'credit_card_pdf', 'ofx'] as const;
export type StatementFormat = (typeof STATEMENT_FORMATS)[number];

export type PeriodSource = 'statement' | 'derived_from_rows';

/** YYYY-MM-DD. */
export type IsoDate = string;

export interface DateRange {
  from: IsoDate;
  to: IsoDate;
}
