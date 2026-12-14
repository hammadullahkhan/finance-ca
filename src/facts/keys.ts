/**
 * Facts the server cannot parse from a statement (doc 02 `upsert_account_facts`).
 * A closed registry: an unknown key is rejected rather than stored, so a typo
 * never silently becomes a fact nothing reads.
 */
import { isIsoDate } from '../ingest/dates.js';
import { maskLongNumbers } from '../ingest/mask.js';
import { MAX_INPUT_CENTS } from '../money.js';
import type { AccountKind } from '../types.js';

export type FactType = 'int_cents' | 'int' | 'percent' | 'date' | 'string' | 'enum' | 'bool';

export interface FactSpec {
  type: FactType;
  /** Account kinds the fact applies to; omitted = any. */
  kinds?: readonly AccountKind[];
  values?: readonly string[];
  /** int_cents only: the value may be negative (room after an over-contribution, an amount owed). Others are refused below zero. */
  signed?: true;
  description: string;
  /** What the model must know before its first call and the name does not say; shown in the tool description. */
  brief?: string;
}

const REGISTERED: readonly AccountKind[] = ['rrsp', 'tfsa', 'fhsa'];
const BORROWED: readonly AccountKind[] = ['mortgage', 'line_of_credit', 'loan'];
const TERM_LOANS: readonly AccountKind[] = ['mortgage', 'loan'];

export const FACT_KEYS: Readonly<Record<string, FactSpec>> = {
  cra_reported_room_cents: {
    type: 'int_cents',
    signed: true,
    kinds: REGISTERED,
    brief: 'exactly as CRA shows it, negative for an excess: RRSP deduction limit, TFSA room on January 1, FHSA participation room',
    description:
      'Contribution/deduction room exactly as shown on CRA My Account or the Notice of Assessment, as of as_of_date. ' +
      'RRSP: the deduction limit for the year. TFSA: room on January 1. FHSA: participation room for the year. Negative if ' +
      'CRA shows an excess (over-contribution): enter it as shown.',
  },
  fhsa_lifetime_contributions_cents: { type: 'int_cents', kinds: ['fhsa'], description: 'Total ever contributed to FHSAs, as of as_of_date.' },
  family_net_income_cents: {
    type: 'int_cents',
    kinds: ['resp'],
    description: 'Adjusted family net income, used only to determine the additional CESG tier.',
  },
  person: {
    type: 'string',
    brief: 'whose it is, when the household has two people: "me", "spouse"; no names; for an RRSP, whose room it uses',
    description:
      'Whose account it is, as a label ("me", "spouse"), not a name. Contribution room belongs to a person: with two people’s ' +
      'plans on file get_registered_room needs it. A spousal RRSP uses the room of the one who contributes. On a chequing ' +
      'account it says whose plan a "TFSA contribution" line pays into.',
  },
  opened_date: { type: 'date', description: 'Date the account was opened. Months before it are never reported as missing a statement.' },
  closed_date: {
    type: 'date',
    description:
      'Date the account was closed or paid off. From that date it is left out of net worth (listed as closed), and ' +
      'months after it are never reported as missing a statement.',
  },
  balance_cents: {
    type: 'int_cents',
    signed: true,
    brief: 'money owed is negative',
    description:
      'Account balance on as_of_date, for accounts with no ingested statements (RRSP, TFSA, RESP, mortgage…). Stored as a ' +
      'user-stated balance. Amounts owed (mortgage, loan, card, line of credit) are negative. null removes the balance ' +
      'stated for as_of_date or, with no as_of_date, the latest one stated.',
  },
  lender: { type: 'string', kinds: BORROWED, description: 'Lender name.' },
  rate_type: { type: 'enum', kinds: BORROWED, values: ['fixed', 'variable'], description: 'Fixed or variable rate.' },
  prepayment_privilege_percent: {
    type: 'percent',
    kinds: ['mortgage'],
    description: 'Annual lump-sum prepayment allowed without penalty, as a percentage of the original principal.',
  },
  // Mortgage terms (doc 05 §5), several of which a loan has too.
  original_principal_cents: { type: 'int_cents', kinds: TERM_LOANS, brief: 'at the start of the term', description: 'Principal at the start of the current term; for a loan, the amount first borrowed.' },
  rate_percent: { type: 'percent', kinds: BORROWED, description: 'Nominal annual interest rate.' },
  compounding: { type: 'enum', kinds: ['mortgage'], values: ['semi_annual', 'monthly'], description: 'Fixed-rate Canadian mortgages compound semi-annually by law.' },
  payment_cents: { type: 'int_cents', kinds: BORROWED, brief: 'positive, one regular payment', description: 'Regular payment (principal + interest, excluding property tax); for a line of credit, the amount paid each month if it is always the same.' },
  payment_frequency: {
    type: 'enum',
    kinds: TERM_LOANS,
    values: ['monthly', 'semi_monthly', 'biweekly', 'accelerated_biweekly', 'weekly', 'accelerated_weekly'],
    description: 'Payment schedule.',
  },
  amortization_months: { type: 'int', kinds: TERM_LOANS, brief: 'left at the start of the term; loan: full length', description: 'Remaining amortization at the start of the term, in months; for a loan, its full length.' },
  term_start_date: { type: 'date', kinds: TERM_LOANS, description: 'Start of the current term; for a loan, the day it was taken out (one payment period before its first payment).' },
  term_end_date: { type: 'date', kinds: TERM_LOANS, brief: 'renewal; loan: last payment', description: 'Maturity (renewal) date of the current term; for a loan, the date of its last payment.' },
  property_assessed_value_cents: { type: 'int_cents', kinds: ['mortgage', 'other'], description: 'Assessed or estimated property value. Counts in net worth even after the mortgage is closed; null once the property is sold.' },
};

/** The keys grouped by the kinds of account they apply to, with enum values and briefs: "mortgage/loan: payment_frequency (monthly|...), ...". */
export function factGuide(): string {
  const groups = new Map<string, string[]>();
  for (const [key, s] of Object.entries(FACT_KEYS)) {
    const note = s.values?.join('|') ?? s.brief;
    const kinds = s.kinds?.join('/') ?? 'any';
    groups.set(kinds, [...(groups.get(kinds) ?? []), note === undefined ? key : `${key} (${note})`]);
  }
  return [...groups].map(([kinds, keys]) => `${kinds}: ${keys.join(', ')}`).join('; ');
}

export class FactError extends Error {
  override name = 'FactError';
}

/** Validates a value for a key and returns its stored string form. */
export function encodeFact(key: string, value: unknown, kind: AccountKind): { stored: string; type: FactType } {
  const spec = FACT_KEYS[key];
  if (!spec) throw new FactError(`unknown fact ${key}; known facts: ${Object.keys(FACT_KEYS).join(', ')}`);
  if (spec.kinds && !spec.kinds.includes(kind)) throw new FactError(`fact ${key} applies to ${spec.kinds.join('/')} accounts, not ${kind}`);
  const bad = (what: string): never => {
    throw new FactError(`fact ${key} must be ${what}`);
  };
  switch (spec.type) {
    case 'int_cents':
    case 'int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) bad(spec.type === 'int_cents' ? 'an integer number of cents' : 'an integer');
      if (spec.type === 'int' && (value as number) < 0) bad('a non-negative integer');
      if (spec.type === 'int_cents' && !spec.signed && (value as number) < 0) bad('a non-negative integer number of cents');
      if (spec.type === 'int_cents' && Math.abs(value as number) > MAX_INPUT_CENTS) bad(`at most ${MAX_INPUT_CENTS} cents in magnitude`);
      return { stored: String(value), type: spec.type };
    case 'percent':
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) bad('a percentage between 0 and 100');
      return { stored: String(value), type: 'percent' };
    case 'date':
      if (typeof value !== 'string' || !isIsoDate(value)) bad('a real date as YYYY-MM-DD');
      return { stored: value as string, type: 'date' };
    case 'enum':
      if (typeof value !== 'string' || !spec.values?.includes(value)) bad(`one of ${spec.values?.join(', ') ?? ''}`);
      return { stored: value as string, type: 'enum' };
    case 'bool':
      if (typeof value !== 'boolean') bad('true or false');
      return { stored: value ? '1' : '0', type: 'bool' };
    case 'string':
      if (typeof value !== 'string' || value.length === 0 || value.length > 100) bad('a non-empty string of at most 100 characters'); // not-a-figure: character count
      // Rule 8: free text never keeps a full account number ("TD acct 1234567890" → "TD acct …7890").
      return { stored: maskLongNumbers(value as string), type: 'string' };
  }
}

export function decodeFact(type: string, stored: string): number | string | boolean {
  switch (type) {
    case 'int_cents':
    case 'int':
    case 'percent':
      return Number(stored);
    case 'bool':
      return stored === '1';
    default:
      return stored;
  }
}
