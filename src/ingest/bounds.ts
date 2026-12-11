/**
 * Size bounds on what a parser hands the pipeline. A statement is untrusted
 * input: a 50 MB file of junk rows must not become a 20 MB tool response, and
 * a 40 KB "description" must not be repeated into every query result. Real
 * bank descriptions are well under 100 characters.
 */
import type { ParseResult, ParserWarning } from './types.js';

export const MAX_DESCRIPTION_CHARS = 200; // not-a-figure: character count
/** Failed rows kept for get_ingest_report; rows_failed still counts them all. */
export const MAX_FAILED_ROWS_KEPT = 100; // not-a-figure: row count
const MAX_RAW_CHARS = 200; // not-a-figure: character count
const MAX_WARNINGS = 100; // not-a-figure: list length

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export function boundParseResult(r: ParseResult): ParseResult {
  let clipped = 0;
  const rows = r.rows.map((row) => {
    if (row.rawDescription.length <= MAX_DESCRIPTION_CHARS) return row;
    clipped++;
    return { ...row, rawDescription: clip(row.rawDescription, MAX_DESCRIPTION_CHARS) };
  });
  const warnings: ParserWarning[] = r.warnings.map((w) => ({ ...w, message: clip(w.message, MAX_RAW_CHARS * 2) }));
  if (clipped > 0) {
    warnings.push({ code: 'description_truncated', message: `${clipped} descriptions were longer than ${MAX_DESCRIPTION_CHARS} characters and were shortened.` });
  }
  const bounded =
    warnings.length > MAX_WARNINGS
      ? [...warnings.slice(0, MAX_WARNINGS - 1), { code: 'warnings_truncated', message: `${warnings.length - (MAX_WARNINGS - 1)} more warnings not shown.` }]
      : warnings;
  return {
    ...r,
    rows,
    warnings: bounded,
    failedRows: r.failedRows.map((f) => ({ ...f, raw: clip(f.raw, MAX_RAW_CHARS), reason: clip(f.reason, MAX_RAW_CHARS) })),
  };
}
