/**
 * CLAUDE.md rule 8: a full account or card number is never stored. Banks
 * usually mask them, but a description ("CARD 4500 1234 5678 9012"), a failed
 * row's raw text or an OFX transfer block (<BANKACCTTO><ACCTID>…) can carry
 * one. Any run of 7 or more digits, optionally split by single spaces, keeps
 * only its last 4 digits. Dates written with "/" or "-" and money amounts
 * (which break at the decimal point) are untouched.
 */
import type { ParseResult } from './types.js';

const LONG_NUMBER = /\d(?: ?\d){6,}/g;

export function maskLongNumbers(text: string): string {
  return text.replace(LONG_NUMBER, (run) => `…${run.replace(/ /g, '').slice(-4)}`);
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
