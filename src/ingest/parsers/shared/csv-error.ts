/**
 * csv-parse error messages can quote the offending field ("value is
 * \"REXALL #1234\""), and they reach the model as an ingest error or a failed
 * row's reason, where no redaction applies. The reason and line number are
 * kept; any quoted text is dropped.
 */
export function csvErrorReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return `file is not valid CSV: ${msg.replace(/"(?:[^"\\]|\\.)*"/g, '(text withheld)')}`;
}
