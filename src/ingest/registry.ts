import type { Institution, StatementFormat } from '../types.js';
import { BANK_CSV_PARSERS } from './parsers/banks.js';
import { genericChequingPdf, genericCreditCardPdf } from './parsers/generic-pdf.js';
import { ofx } from './parsers/ofx.js';
import { tdChequingCsv } from './parsers/td-chequing-csv.js';
import { tdCreditCardPdf } from './parsers/td-credit-card-pdf.js';
import { tdCreditCardCsv } from './parsers/td-credit-card-csv.js';
import type { DetectionResult, ParserInput, StatementParser } from './types.js';

/** Every parser, in no particular order. Doc 04 §3 lists which task adds each. */
export const PARSERS: readonly StatementParser[] = [tdChequingCsv, tdCreditCardCsv, tdCreditCardPdf, ...BANK_CSV_PARSERS, ofx, genericChequingPdf, genericCreditCardPdf];

/** Statement formats that can hold each account kind; used to break detection ties. */
export const FORMATS_FOR_KIND: Partial<Record<string, readonly StatementFormat[]>> = {
  chequing: ['chequing_csv', 'chequing_pdf', 'ofx'],
  savings: ['chequing_csv', 'chequing_pdf', 'ofx'],
  credit_card: ['credit_card_csv', 'credit_card_pdf', 'ofx'],
};

/** Below this, the pipeline asks the user which bank/format instead of guessing (doc 04 §4). */
export const MIN_CONFIDENCE = 0.6;
/** Two candidates closer than this are ambiguous, even if both are confident. */
export const AMBIGUITY_MARGIN = 0.1;

export interface Ranked {
  parser: StatementParser;
  detection: DetectionResult;
}

export function rankParsers(input: ParserInput, parsers: readonly StatementParser[] = PARSERS): Ranked[] {
  return parsers
    .map((parser) => ({ parser, detection: parser.detect(input) }))
    .filter((r) => r.detection.confidence > 0)
    .sort((a, b) => b.detection.confidence - a.detection.confidence);
}

export type Resolution =
  | { kind: 'ok'; parser: StatementParser; detection: DetectionResult }
  | { kind: 'needs_bank'; candidates: { parser_id: string; institution: Institution; format: StatementFormat; confidence: number }[] };

/** Picks a parser: explicit bank/format first, else detection with the confidence rules. */
export function resolveParser(
  input: ParserInput,
  explicit: { bank?: Institution | undefined; format?: StatementFormat | undefined },
  parsers: readonly StatementParser[] = PARSERS,
): Resolution {
  const pool = parsers.filter(
    (p) => (explicit.bank === undefined || p.institution === explicit.bank || p.generic === true) && (explicit.format === undefined || p.format === explicit.format),
  );
  const ranked = rankParsers(input, pool);
  const candidates = ranked.map((r) => ({
    parser_id: r.parser.id,
    institution: r.parser.institution,
    format: r.parser.format,
    confidence: r.detection.confidence,
  }));

  // Both bank and format given and exactly one parser fits: the user has
  // decided. Parse even a badly damaged file, so its bad lines are reported
  // rather than the whole file refused.
  const only = pool[0];
  if (explicit.bank !== undefined && explicit.format !== undefined && pool.length === 1 && only) {
    return { kind: 'ok', parser: only, detection: only.detect(input) };
  }
  const top = ranked[0];
  if (!top) return { kind: 'needs_bank', candidates };
  const second = ranked[1];
  const ambiguous = second !== undefined && top.detection.confidence - second.detection.confidence < AMBIGUITY_MARGIN;
  if (top.detection.confidence < MIN_CONFIDENCE || ambiguous) return { kind: 'needs_bank', candidates };
  return { kind: 'ok', parser: top.parser, detection: top.detection };
}
