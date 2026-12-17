/**
 * CLAUDE.md rule 8: a full account or card number is never stored. Banks
 * usually mask them, but a description ("CARD 4500 1234 5678 9012"), a failed
 * row's raw text or an OFX transfer block (<BANKACCTTO><ACCTID>…) can carry
 * one. Any run of 7 or more digits, optionally split by single spaces, keeps
 * only its last 4 digits. So does a number written in groups joined by dashes,
 * dots or several spaces ("4500-1234-5678-9012", "3712-345678-90123",
 * "00123-004-1234567") when it has 12 or more digits in groups of 3 or more.
 * A social insurance number written with dashes ("123-456-789", three groups of
 * three, as on a T4 or a notice of assessment) keeps its last 4 too.
 * Dates (2-digit groups), phone numbers (10 digits) and money amounts (which
 * break at the decimal point or comma) are untouched.
 */
import type { ParseResult } from './types.js';

const LONG_NUMBER = /\d(?: ?\d){6,}/g;
/** A SIN with dashes: 3-3-3. A phone number is 3-3-4 and a date 4-2-2, so neither matches. */
const SIN_SHAPE = /(?<![\d-])\d{3}-\d{3}-\d{3}(?![\d-])/g;
const GROUPED_NUMBER = /\d+(?:(?:[-.]| {2,})\d+)+/g;
const MIN_GROUPED_DIGITS = 12; // not-a-figure: shortest card/account number written in groups
const MIN_GROUP = 3; // not-a-figure: dates have 2-digit groups

export function maskLongNumbers(text: string): string {
  const last4 = (run: string): string => `…${run.replace(/\D/g, '').slice(-4)}`;
  return text
    .replace(GROUPED_NUMBER, (run) => {
      const groups = run.split(/[-.]| {2,}/);
      return groups.join('').length >= MIN_GROUPED_DIGITS && groups.every((g) => g.length >= MIN_GROUP) ? last4(run) : run;
    })
    .replace(SIN_SHAPE, last4)
    .replace(LONG_NUMBER, last4);
}

/**
 * Text as it may be stored and shown: NFC ("É" as one character or as E +
 * combining accent is one text, so the same row from two files has one natural
 * key), invisible format characters removed (zero-width spaces, soft hyphens,
 * byte-order marks, bidirectional overrides: they hide or reorder text in what
 * the model reads, and split words and numbers so that a keyword rule or the
 * card-number mask misses them), and other control characters (NUL, escape
 * codes, line breaks inside a field) turned into spaces.
 */
export function cleanText(text: string): string {
  return text.normalize('NFC').replace(/\p{Cf}/gu, '').replace(/\p{Cc}/gu, ' ');
}

/** Clean, then mask: masking a cleaned text, a number split by invisible characters is still one run. */
const safe = (text: string): string => maskLongNumbers(cleanText(text));

/** The parse result with every free-text field cleaned and masked. Applied by the pipeline to every parser's output. */
export function maskParseResult(r: ParseResult): ParseResult {
  return {
    ...r,
    rows: r.rows.map((row) => ({ ...row, rawDescription: safe(row.rawDescription) })),
    failedRows: r.failedRows.map((f) => ({ ...f, raw: safe(f.raw), reason: safe(f.reason) })),
    warnings: r.warnings.map((w) => ({ ...w, message: safe(w.message) })),
  };
}
