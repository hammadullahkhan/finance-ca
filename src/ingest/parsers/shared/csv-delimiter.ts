/**
 * "CSV" exports are not always comma-separated: Excel in a French locale saves
 * with semicolons (the comma is the decimal separator there), and its "Unicode
 * text" save uses tabs. The separator is chosen from a sample: the candidate
 * that splits at least 80% of the sample rows into the same number of fields,
 * and the most fields, wins; a tie keeps the comma. A comma file whose
 * descriptions contain semicolons stays comma: split on semicolons, its rows
 * would not agree on a field count.
 */
import { parse } from 'csv-parse/sync';

const CANDIDATES = [',', ';', '\t'] as const;
const SAMPLE_CHARS = 4096; // not-a-figure: sample size in characters
const SAMPLE_ROWS = 20; // not-a-figure: rows sampled
const AGREEMENT = 0.8; // not-a-figure: share of rows that must agree

export function detectDelimiter(text: string): string {
  const sample = text.slice(0, SAMPLE_CHARS);
  let best: string = ',';
  let bestFields = 0;
  for (const d of CANDIDATES) {
    let records: string[][];
    try {
      records = parse(sample, { delimiter: d, relax_column_count: true, relax_quotes: true, skip_empty_lines: true, bom: true, to_line: SAMPLE_ROWS });
    } catch {
      continue;
    }
    // The sample may cut the last row short.
    const rows = records.length > 1 && sample.length === SAMPLE_CHARS ? records.slice(0, -1) : records;
    if (rows.length === 0) continue;
    const counts = new Map<number, number>();
    for (const r of rows) counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    const [fields, n] = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0] ?? [0, 0];
    if (fields >= 2 && n / rows.length >= AGREEMENT && fields > bestFields) {
      best = d;
      bestFields = fields;
    }
  }
  return best;
}
