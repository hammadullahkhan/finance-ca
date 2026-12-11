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

/** The parse result with every free-text field masked. Applied by the pipeline to every parser's output. */
export function maskParseResult(r: ParseResult): ParseResult {
  return {
    ...r,
    // NFC as well: "É" as one character or as E + combining accent (some exports, macOS) is stored one way,
    // so the same row from two files has one natural key and one stored text.
    rows: r.rows.map((row) => ({ ...row, rawDescription: maskLongNumbers(row.rawDescription.normalize('NFC')) })),
    failedRows: r.failedRows.map((f) => ({ ...f, raw: maskLongNumbers(f.raw), reason: maskLongNumbers(f.reason) })),
    warnings: r.warnings.map((w) => ({ ...w, message: maskLongNumbers(w.message) })),
  };
}
