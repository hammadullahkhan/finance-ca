/**
 * Shared parser for headerless CSV exports shaped
 *   date(MM/DD/YYYY), description, debit, credit, running_balance
 * (TD chequing; TD card very likely the same — doc 04 §3.1, verify against a
 * real export).
 *
 * Exactly one of debit/credit is populated, both written as positive numbers.
 * Debit = money out → negative. The running balance gives a per-row check.
 */
import { parse } from 'csv-parse/sync';
import { MoneyError, parseStatementAmount } from '../../../money.js';
import type { AccountKind, Institution } from '../../../types.js';
import { dateOrderWarning, parseExportDate, parseExportDateEither, slashDateOrder } from '../../dates.js';
import { SNIFF_BYTES, type DetectionResult, type FailedRow, type ParseResult, type ParsedRow, type ParserInput, type ParserWarning } from '../../types.js';
import { csvErrorReason } from './csv-error.js';
import { detectDelimiter } from './csv-delimiter.js';
import { decodeText } from './decode.js';

export interface DebitCreditBalanceOptions {
  institution: Institution;
  kind: AccountKind;
  /**
   * How the export writes the running balance. 'asset': positive = money you
   * have (chequing). 'owed': positive = amount owing (credit cards); it is
   * negated so liabilities are negative (doc 04 §2).
   */
  balanceConvention: 'asset' | 'owed';
}

interface CsvRecord {
  record: string[];
  raw: string;
  info: { lines: number };
}

const COLUMNS = 5;

const isAmount = (t: string): boolean => {
  try {
    parseStatementAmount(t);
    return true;
  } catch {
    return false;
  }
};

function readRecords(input: ParserInput): CsvRecord[] {
  const text = decodeText(input.bytes);
  return parse(text, {
    delimiter: detectDelimiter(text),
    raw: true,
    info: true,
    relax_column_count: true,
    skip_empty_lines: true,
    bom: true,
  }) as unknown as CsvRecord[]; // `raw` + `info` change the record shape; csv-parse's types don't model that.
}

/**
 * Which way the balance moves in these records: a debit lowers a bank account's
 * balance ('asset') and raises what a card owes ('owed'). null unless every
 * step fits exactly one of the two, in one row order, over at least two steps.
 */
function balanceDirection(records: readonly CsvRecord[]): 'asset' | 'owed' | null {
  const rows: { amount: number; balance: number }[] = [];
  for (const { record: r } of records) {
    try {
      const debit = (r[2] ?? '').trim();
      rows.push({ amount: debit !== '' ? -parseStatementAmount(debit) : parseStatementAmount((r[3] ?? '').trim()), balance: parseStatementAmount(r[4] ?? '') });
    } catch {
      return null;
    }
  }
  if (rows.length < 3) return null;
  const fits = (sign: 1 | -1): boolean =>
    [rows, [...rows].reverse()].some((order) => order.every((r, i) => { const prev = order[i - 1]; return prev === undefined || prev.balance + sign * r.amount === r.balance; }));
  const asset = fits(1);
  const owed = fits(-1);
  return asset === owed ? null : asset ? 'asset' : 'owed';
}

/** Shape-only detection, shared by the parsers that use this format. */
export function detectShape(input: ParserInput): DetectionResult & { balance: 'asset' | 'owed' | null } {
  const none = { confidence: 0, balance: null };
  if (!input.filename.toLowerCase().endsWith('.csv')) return { ...none, reason: 'not a .csv file' };
  let records: CsvRecord[];
  try {
    // Rows of empty cells (Excel leaves ",,,," after the data) are skipped by parse, so not sampled here.
    records = readRecords({ ...input, bytes: input.bytes.subarray(0, SNIFF_BYTES) })
      .filter((r) => r.record.some((c) => c.trim() !== ''))
      .slice(0, 8);
  } catch {
    return { ...none, reason: 'not parseable as CSV' };
  }
  // The 4 KB slice may cut the last record; ignore it.
  const sample = records.slice(0, Math.max(1, records.length - 1));
  const matching = sample.filter(
    (r) => r.record.length === COLUMNS && parseExportDateEither(r.record[0] ?? '') !== null && isAmount(r.record[4] ?? ''),
  );
  if (sample.length === 0 || matching.length / sample.length < 0.8) {
    return { ...none, reason: 'not date,description,debit,credit,balance' };
  }
  return { confidence: 0.75, reason: 'headerless date,description,debit,credit,balance CSV', balance: balanceDirection(matching) };
}

function chainBreaks(rows: readonly ParsedRow[]): number[] {
  const breaks: number[] = [];
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1];
    const cur = rows[i];
    if (prev?.balanceCents === undefined || cur?.balanceCents === undefined) continue;
    if (prev.balanceCents + cur.amountCents !== cur.balanceCents) breaks.push(i);
  }
  return breaks;
}

export function parseDebitCreditBalanceCsv(input: ParserInput, opts: DebitCreditBalanceOptions): ParseResult {
  const rows: ParsedRow[] = [];
  const failedRows: FailedRow[] = [];
  const warnings: ParserWarning[] = [];
  const empty = (): ParseResult => ({
    accountHint: { institution: opts.institution, kind: opts.kind },
    period: null,
    periodSource: 'derived_from_rows',
    openingBalanceCents: null,
    closingBalanceCents: null,
    rows,
    failedRows,
    warnings,
  });

  let records: CsvRecord[];
  try {
    records = readRecords(input);
  } catch (err) {
    failedRows.push({ line: 0, raw: '', reason: csvErrorReason(err) });
    return empty();
  }

  // Date order from the whole file (dates.ts slashDateOrder): month/day unless the dates prove day/month.
  const dateTexts = records.filter((r) => r.record.length === COLUMNS).map((r) => r.record[0] ?? '');
  const reading = slashDateOrder(dateTexts);
  if (reading.order === 'mixed') {
    throw new Error('the dates are neither consistently month/day/year nor day/month/year (some first numbers and some second numbers are above 12)');
  }
  const order = reading.order;
  const parseDate = (t: string): string | null => parseExportDate(t, order);
  const orderWarning = dateOrderWarning(reading);
  if (orderWarning) warnings.push(orderWarning);

  for (const { record: f, raw, info } of records) {
    const line = info.lines;
    const fail = (reason: string): void => {
      failedRows.push({ line, raw: raw.replace(/\r?\n$/, ''), reason });
    };

    if (f.every((c) => c.trim() === '')) continue; // a blank row, as Excel leaves (",,,,")
    if (f.length !== COLUMNS) {
      fail(`expected ${COLUMNS} columns, got ${f.length}`);
      continue;
    }
    const [dateText = '', description = '', debitText = '', creditText = '', balanceText = ''] = f;
    const txnDate = parseDate(dateText);
    if (!txnDate) {
      fail(`invalid date ${JSON.stringify(dateText)} (expected ${order === 'dmy' ? 'DD/MM/YYYY' : 'MM/DD/YYYY'})`);
      continue;
    }
    const debit = debitText.trim();
    const credit = creditText.trim();
    if ((debit === '') === (credit === '')) {
      fail('exactly one of debit / credit must be filled in');
      continue;
    }

    let amountCents: number;
    let balanceCents: number | undefined;
    try {
      const magnitude = parseStatementAmount(debit !== '' ? debit : credit);
      if (magnitude < 0) {
        fail('debit / credit columns are expected to be positive');
        continue;
      }
      amountCents = debit !== '' ? -magnitude : magnitude;
      if (amountCents === 0) amountCents = 0; // no -0
      const bal = balanceText.trim();
      if (bal !== '') {
        const b = parseStatementAmount(bal);
        balanceCents = opts.balanceConvention === 'owed' ? -b : b;
        if (balanceCents === 0) balanceCents = 0;
      }
    } catch (err) {
      if (err instanceof MoneyError) {
        fail(err.message);
        continue;
      }
      throw err;
    }

    if (balanceCents === undefined) {
      warnings.push({ code: 'missing_running_balance', message: 'row has no running balance', line });
    }
    const row: ParsedRow = { txnDate, amountCents, rawDescription: description.trim(), line };
    if (balanceCents !== undefined) row.balanceCents = balanceCents;
    rows.push(row);
  }

  if (rows.length === 0) {
    warnings.push({ code: 'no_transactions', message: 'no transaction rows could be parsed' });
    return empty();
  }

  // Exports may be oldest-first or newest-first. The running balance decides;
  // dates break a tie (e.g. a single row).
  const reversed = [...rows].reverse();
  const asIsBreaks = chainBreaks(rows);
  const revBreaks = chainBreaks(reversed);
  const first = rows[0];
  const last = rows[rows.length - 1];
  const datesDescending = first !== undefined && last !== undefined && first.txnDate > last.txnDate;
  const useReversed = revBreaks.length < asIsBreaks.length || (revBreaks.length === asIsBreaks.length && datesDescending);
  const ordered = useReversed ? reversed : rows;
  const breaks = useReversed ? revBreaks : asIsBreaks;

  for (const i of breaks) {
    const r = ordered[i];
    warnings.push({
      code: 'running_balance_mismatch',
      message: 'previous balance + this amount does not equal this row’s balance; a row may be missing or misread',
      ...(r?.line !== undefined ? { line: r.line } : {}),
    });
  }

  const dates = ordered.map((r) => r.txnDate).sort();
  const firstRow = ordered[0];
  const lastRow = ordered[ordered.length - 1];
  return {
    accountHint: { institution: opts.institution, kind: opts.kind },
    period: { from: dates[0] ?? '', to: dates[dates.length - 1] ?? '' },
    periodSource: 'derived_from_rows',
    openingBalanceCents: firstRow?.balanceCents !== undefined ? firstRow.balanceCents - firstRow.amountCents : null,
    closingBalanceCents: lastRow?.balanceCents ?? null,
    rows: ordered,
    failedRows,
    warnings,
  };
}
