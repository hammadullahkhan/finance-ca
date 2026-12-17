/**
 * A statement the assistant read from a picture (a photo, a screenshot, a scanned PDF) and sent as figures (doc 04 §3.3).
 *
 * The server has no OCR. The model reads the picture; the server keeps what it sent only when the figures add up to the
 * cent: opening + every row = closing. One misread digit breaks that sum, so nothing is stored and the model is told by
 * how much it is off. The check cannot catch two errors that cancel, or a misread date or description; the batch says it
 * came from a picture (warning transcribed_from_image).
 */
import { plainCents, sumCents } from '../money.js';
import type { AccountKind, DateRange, Institution, IsoDate } from '../types.js';
import { addDays } from './dates.js';
import type { ParseResult, StatementParser } from './types.js';

export const TRANSCRIBABLE_KINDS = ['chequing', 'savings', 'credit_card'] as const satisfies readonly AccountKind[];
export type TranscribableKind = (typeof TRANSCRIBABLE_KINDS)[number];

export interface TranscribedRow {
  date: IsoDate;
  posted_date?: IsoDate | undefined;
  description: string;
  /** Money out negative, money in positive (rule 3), from the account holder's side. */
  amount_cents: number;
}

export interface Transcription {
  kind: TranscribableKind;
  bank?: Institution | undefined;
  /** Last 4 digits only (rule 8). */
  account_last4?: string | undefined;
  period: DateRange;
  /** On a credit card, the amount owed is negative. */
  opening_balance_cents: number;
  closing_balance_cents: number;
  rows: TranscribedRow[];
}

/** File types a statement picture comes as. A scanned PDF is accepted too, once it shows no text layer. */
export const PICTURE_FILE = /\.(png|jpe?g|webp|gif|bmp|tiff?|heic|heif)$/i;

/** A card statement lists purchases made up to a cycle before its period (posted late); a bank account's rows fall within it. */
const CARD_DAYS_BEFORE_PERIOD = 31;

export const TRANSCRIBED_WARNING = 'transcribed_from_image';

/** Why the figures cannot be stored as sent, or null when they can. */
export function transcriptionProblem(t: Transcription): string | null {
  if (t.period.from > t.period.to) return `the period runs from ${t.period.from} to ${t.period.to}, which is backwards`;
  const earliest = t.kind === 'credit_card' ? addDays(t.period.from, -CARD_DAYS_BEFORE_PERIOD) : t.period.from;
  const outside = t.rows.findIndex((r) => r.date < earliest || r.date > t.period.to);
  if (outside >= 0) {
    const r = t.rows[outside];
    return `row ${String(outside + 1)} is dated ${r?.date ?? ''}, outside the statement period ${t.period.from} to ${t.period.to}; a date was probably misread`;
  }
  const total = sumCents(t.rows.map((r) => r.amount_cents));
  const reached = t.opening_balance_cents + total;
  if (reached !== t.closing_balance_cents) {
    return (
      `the figures do not add up: opening ${plainCents(t.opening_balance_cents)} + rows ${plainCents(total)} = ${plainCents(reached)}, ` +
      `but the closing balance is ${plainCents(t.closing_balance_cents)} (off by ${plainCents(t.closing_balance_cents - reached)}). ` +
      'A row was missed or misread, a sign is wrong (money out is negative), or a balance was misread. Look at the picture again'
    );
  }
  // On a card most rows are purchases. Every sign flipped still adds up (-o - rows = -c), so the sum alone cannot catch it.
  const positive = t.rows.filter((r) => r.amount_cents > 0).length;
  if (t.kind === 'credit_card' && t.closing_balance_cents > 0 && positive * 2 > t.rows.length) {
    return 'the signs look reversed for a credit card: purchases are money out (negative), payments and refunds are positive, and an amount owed is a negative balance';
  }
  return null;
}

/** The transcription as a parser, so it goes through the same account, overlap, dedup and storage steps as any file. */
export function transcriptionParser(t: Transcription): StatementParser {
  return {
    id: 'transcribed-image',
    version: 1,
    institution: t.bank ?? 'Other',
    format: t.kind === 'credit_card' ? 'credit_card_pdf' : 'chequing_pdf',
    generic: true,
    detect: () => ({ confidence: 1, reason: 'figures read from a picture by the assistant' }),
    parse: (): ParseResult => {
      const problem = transcriptionProblem(t);
      if (problem !== null) throw new Error(`${problem}. Nothing was stored`);
      return {
        accountHint: {
          institution: t.bank ?? 'Other',
          kind: t.kind,
          ...(t.account_last4 === undefined ? {} : { mask: t.account_last4 }),
        },
        period: t.period,
        periodSource: 'statement',
        openingBalanceCents: t.opening_balance_cents,
        closingBalanceCents: t.closing_balance_cents,
        rows: t.rows.map((r, i) => ({
          txnDate: r.date,
          ...(r.posted_date === undefined ? {} : { postedDate: r.posted_date }),
          amountCents: r.amount_cents,
          rawDescription: r.description,
          line: i + 1,
        })),
        failedRows: [],
        warnings: [
          {
            code: TRANSCRIBED_WARNING,
            message:
              'Read from a picture by the assistant, not from a bank file. It adds up to the cent, so no amount is missing, but a date or description may be misread.',
          },
        ],
      };
    },
  };
}
