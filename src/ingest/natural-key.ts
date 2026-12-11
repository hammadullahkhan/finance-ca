import { createHash } from 'node:crypto';
import type { ParsedRow } from './types.js';

export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');

/**
 * normalize() from doc 03 "The natural key": Unicode NFC (É as one character
 * or as E + combining accent is the same text), uppercase, collapse whitespace,
 * and drop a trailing reference number (a run of 6+ digits, optionally
 * prefixed REF / REF# / #) that some banks vary between exports.
 */
export function normalizeDescription(raw: string): string {
  return raw
    .normalize('NFC')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\s+(?:REF\s*#?|#)?\s*\d{6,}$/, '')
    .trim();
}

/**
 * natural_key = sha256(txn_date | amount_cents | normalize(raw_description) | occurrence_index)
 *
 * occurrence_index is the 0-based index of this exact tuple within its source
 * file, so two identical same-day charges are two transactions and re-ingesting
 * the same file reproduces the same keys.
 */
export function naturalKeys(rows: readonly ParsedRow[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const tuple = `${r.txnDate}|${r.amountCents}|${normalizeDescription(r.rawDescription)}`;
    const idx = seen.get(tuple) ?? 0;
    seen.set(tuple, idx + 1);
    return sha256(`${tuple}|${idx}`);
  });
}
