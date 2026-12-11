/**
 * Column-mapped CSV reader for bank exports with no running balance
 * (RBC, Scotiabank, BMO, CIBC — doc 04 §3, tasks 4.3 / 4.5).
 *
 * A bank is a `Layout`: where the columns are (by header name, or by position
 * for headerless files), how dates are written, how the sign works, and how to
 * tell a card from a bank account. Fixing a layout after seeing a real export
 * is a one-line change here, not a new parser.
 *
 * These exports carry no balances, so reconciliation is reported as not
 * possible, and they are date-range exports (overlaps de-duplicated by
 * natural key). An account number column is reduced to its last 4 digits
 * before it leaves this module (CLAUDE.md rule 8).
 */
import { parse } from 'csv-parse/sync';
import { parseStatementAmount } from '../../../money.js';
import type { AccountKind, Institution, StatementFormat } from '../../../types.js';
import { dateOrderWarning, isoDate, parseExportDate, parseExportDateEither, slashDateOrder } from '../../dates.js';
import { maskLongNumbers } from '../../mask.js';
import { SNIFF_BYTES, type DetectionResult, type FailedRow, type ParseResult, type ParsedRow, type ParserInput, type ParserWarning, type StatementParser } from '../../types.js';
import { csvErrorReason } from './csv-error.js';
import { detectDelimiter } from './csv-delimiter.js';
import { decodeText } from './decode.js';

export type DateFormat = 'mdy' | 'iso' | 'compact';
export type Field = 'date' | 'posted' | 'description' | 'amount' | 'debit' | 'credit' | 'account' | 'account_type' | 'type';

/** A row of empty cells (",,,,"), as Excel leaves after the data: not a row, for detection or parsing. */
const notBlank = (r: { record: string[] }): boolean => r.record.some((c) => c.trim() !== '');

export interface Layout {
  institution: Institution;
  /** Header names per field (case- and space-insensitive), or `positions` for headerless files. */
  headers?: Partial<Record<Field, string[]>>;
  /** Headerless: column index per field. `description` may span several columns. */
  positions?: Partial<Record<Exclude<Field, 'description'>, number>> & { description: number[] };
  /** Extra description columns joined after the main one (header layouts). */
  descriptionExtra?: string[];
  dateFormat: DateFormat;
  /**
   * Sign of `amount`: 'as_is' (money out already negative), 'charge_positive'
   * (a card export writing purchases as positive: negated), or 'by_type'
   * (unsigned amount; the `type` column says debit or credit).
   * debit/credit columns are always unsigned: debit = out.
   */
  amountSign: 'as_is' | 'charge_positive' | 'by_type';
  /** A second amount column in another currency (RBC's USD$): a row with only that amount is refused, never summed as CAD. */
  foreignAmount?: { header: string; currency: string };
  /** Account kind from an account-type column value. */
  kindFromType?: (value: string) => AccountKind | undefined;
  /** Kind when the file itself cannot say (no type column): decided per parser. */
  impliedKind?: (records: string[][], header: string[] | null) => AccountKind | undefined;
  /** Headerless: exact column count, and any extra per-row check that tells this bank apart. */
  columnCount?: number;
  rowCheck?: (cells: string[]) => boolean;
  /** Lines before the header to skip (BMO writes a preamble). */
  preambleUntil?: RegExp;
}

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9#$]/g, '');

/** 'dmy' and 'either' are never a layout's format: a file's own dates select dmy (slashDateOrder), and sniffing accepts either. */
function parseDate(v: string, f: DateFormat | 'dmy' | 'either'): string | null {
  const s = v.trim().replace(/^'/, '');
  if (f === 'mdy' || f === 'dmy') return parseExportDate(s, f);
  if (f === 'either') return parseExportDateEither(s);
  const m = f === 'iso' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s) : /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  return m ? isoDate(Number(m[1]), Number(m[2]), Number(m[3])) : null;
}

/** Unsigned or signed money text to cents; blank → null. English or French form (parseStatementAmount), and a leading "+". */
function money(v: string | undefined): number | null {
  const s = (v ?? '').trim().replace(/^\+/, '');
  return s === '' ? null : parseStatementAmount(s);
}

/** Last 4 digits of an account/card number column, or undefined. */
export function lastFour(v: string | undefined): string | undefined {
  const d = (v ?? '').replace(/\D/g, '');
  return d.length >= 4 ? d.slice(-4) : undefined;
}

interface Table {
  header: string[] | null;
  /** [line, cells, raw] */
  rows: { line: number; cells: string[]; raw: string }[];
}

function readTable(input: ParserInput, layout: Layout, limitBytes?: number): Table {
  const text = limitBytes ? decodeText(input.bytes.subarray(0, limitBytes), { partial: true }) : decodeText(input.bytes);
  let records: { record: string[]; raw: string; info: { lines: number } }[];
  try {
    records = parse(text, { delimiter: detectDelimiter(text), raw: true, info: true, relax_column_count: true, skip_empty_lines: true, bom: true, relax_quotes: true }) as unknown as typeof records;
  } catch (err) {
    // csv-parse throws its own CsvError (e.g. an unclosed quote); refuse the file in plain words.
    throw new Error(csvErrorReason(err), { cause: err });
  }
  let start = 0;
  if (layout.preambleUntil) {
    const i = records.findIndex((r) => layout.preambleUntil?.test(r.record.join(',')));
    start = i >= 0 ? i : records.length;
  }
  const body = records.slice(start);
  if (layout.headers) {
    const [head, ...rest] = body;
    return { header: head ? head.record.map((h) => h.trim()) : null, rows: rest.filter(notBlank).map((r) => ({ line: r.info.lines, cells: r.record, raw: r.raw.trim() })) };
  }
  return { header: null, rows: body.filter(notBlank).map((r) => ({ line: r.info.lines, cells: r.record, raw: r.raw.trim() })) };
}

/** Column index per field from the header, or null when a required field is missing. */
function columns(layout: Layout, header: string[] | null): Partial<Record<Field, number>> | null {
  if (layout.positions) {
    const { description, ...rest } = layout.positions;
    return { ...rest, description: description[0] ?? 0 };
  }
  if (!header || !layout.headers) return null;
  const idx = header.map(norm);
  const out: Partial<Record<Field, number>> = {};
  for (const [field, names] of Object.entries(layout.headers) as [Field, string[]][]) {
    const i = idx.findIndex((h) => names.map(norm).includes(h));
    if (i >= 0) out[field] = i;
  }
  const hasAmount = out.amount !== undefined || (out.debit !== undefined && out.credit !== undefined);
  return out.date !== undefined && out.description !== undefined && hasAmount ? out : null;
}

export interface MappedCsvParserOptions {
  id: string;
  version: number;
  format: StatementFormat;
  /** The account kind(s) this parser object accepts; the file's own kind decides. */
  kinds: readonly AccountKind[];
  layout: Layout;
  /** Filename hints that raise confidence. */
  filenameHint?: RegExp;
}

export function mappedCsvParser(o: MappedCsvParserOptions): StatementParser {
  const { layout } = o;

  /** The account kind of a whole file, or undefined if it cannot be told. */
  function fileKind(t: Table, cols: Partial<Record<Field, number>>): AccountKind | undefined {
    if (cols.account_type !== undefined && layout.kindFromType) {
      const kinds = new Set(t.rows.map((r) => layout.kindFromType?.(r.cells[cols.account_type ?? -1] ?? '')).filter((k) => k !== undefined));
      return kinds.size === 1 ? [...kinds][0] : undefined;
    }
    return layout.impliedKind?.(t.rows.map((r) => r.cells), t.header);
  }

  /** Date parses, the money column(s) parse, and the bank's own shape check passes. */
  function rowLooksValid(cells: string[], cols: Partial<Record<Field, number>>): boolean {
    if (layout.columnCount !== undefined && cells.length !== layout.columnCount) return false;
    if (parseDate(cells[cols.date ?? -1] ?? '', layout.dateFormat === 'mdy' ? 'either' : layout.dateFormat) === null) return false;
    const parses = (i: number | undefined): boolean => {
      try {
        return i !== undefined && money(cells[i]) !== null;
      } catch {
        return false;
      }
    };
    const moneyOk = cols.amount !== undefined ? parses(cols.amount) : parses(cols.debit) || parses(cols.credit);
    return moneyOk && (layout.rowCheck?.(cells) ?? true);
  }

  return {
    id: o.id,
    version: o.version,
    institution: layout.institution,
    format: o.format,

    detect(input: ParserInput): DetectionResult {
      if (!input.filename.toLowerCase().endsWith('.csv')) return { confidence: 0, reason: 'not a .csv file' };
      let t: Table;
      try {
        t = readTable(input, layout, SNIFF_BYTES * 2); // a preamble (BMO) can push the first rows further in
      } catch {
        return { confidence: 0, reason: 'not parseable as CSV' };
      }
      const cols = columns(layout, t.header);
      if (!cols) return { confidence: 0, reason: `not the ${layout.institution} column layout` };
      const sample = t.rows.slice(0, Math.max(1, Math.min(10, t.rows.length - 1)));
      const ok = sample.filter((r) => rowLooksValid(r.cells, cols)).length;
      if (sample.length === 0 || ok / sample.length < 0.8) return { confidence: 0, reason: `rows do not match the ${layout.institution} layout` };
      const kind = fileKind(t, cols);
      if (kind !== undefined && !o.kinds.includes(kind)) return { confidence: 0, reason: `a ${kind} file, not ${o.kinds.join('/')}` };
      // A named header is strong evidence; a headerless shape less so.
      let c = layout.headers ? 0.85 : 0.7;
      if (kind !== undefined) c += 0.1;
      if (o.filenameHint?.test(input.filename)) c += 0.05;
      return { confidence: Math.min(c, 0.98), reason: `${layout.institution} ${layout.headers ? 'header' : 'column shape'}${kind ? `, ${kind}` : ''}` };
    },

    parse(input: ParserInput): ParseResult {
      const t = readTable(input, layout);
      const cols = columns(layout, t.header);
      if (!cols) throw new Error(`the header does not have the ${layout.institution} columns (date, description, amount)`);
      const warnings: ParserWarning[] = [];
      const failedRows: FailedRow[] = [];
      const rows: ParsedRow[] = [];
      const masks = new Set<string>();
      const kind = fileKind(t, cols) ?? o.kinds[0] ?? 'chequing';
      const descCols = layout.positions ? layout.positions.description : [cols.description ?? -1];
      const extra = layout.descriptionExtra && t.header ? layout.descriptionExtra.map((n) => t.header?.map(norm).indexOf(norm(n)) ?? -1).filter((i) => i >= 0) : [];

      const foreignCol = layout.foreignAmount && t.header ? t.header.map(norm).indexOf(norm(layout.foreignAmount.header)) : -1;
      const foreignReason = layout.foreignAmount ? `amount is in the ${layout.foreignAmount.currency} column only; ` + `${layout.foreignAmount.currency} accounts are not supported: their amounts would be added to Canadian-dollar totals, and the server looks up no exchange rates` : '';
      // Slash dates: month/day unless the file's own dates prove day/month (dates.ts slashDateOrder).
      let dateFormat: DateFormat | 'dmy' = layout.dateFormat;
      if (layout.dateFormat === 'mdy' && cols.date !== undefined) {
        const reading = slashDateOrder(t.rows.map((r) => (r.cells[cols.date ?? -1] ?? '').trim().replace(/^'/, '')));
        if (reading.order === 'mixed') {
          throw new Error('the dates are neither consistently month/day/year nor day/month/year (some first numbers and some second numbers are above 12)');
        }
        dateFormat = reading.order;
        const w = dateOrderWarning(reading);
        if (w) warnings.push(w);
      }
      for (const r of t.rows) {
        const cell = (f: Field): string => (cols[f] === undefined ? '' : (r.cells[cols[f]] ?? '').trim());
        const fail = (reason: string): void => {
          failedRows.push({ line: r.line, raw: maskLongNumbers(r.raw), reason });
        };
        if (r.cells.every((c) => c.trim() === '')) continue;
        const date = parseDate(cell('date'), dateFormat);
        if (!date) {
          fail(`invalid date ${JSON.stringify(cell('date'))}`);
          continue;
        }
        let cents: number;
        try {
          if (cols.amount !== undefined) {
            const a = money(cell('amount'));
            if (a === null && foreignCol >= 0 && (r.cells[foreignCol] ?? '').trim() !== '') throw new Error(foreignReason);
            if (a === null) throw new Error('blank amount');
            if (layout.amountSign === 'charge_positive') cents = -a;
            else if (layout.amountSign === 'by_type') {
              const ty = cell('type').toLowerCase();
              if (!/debit|credit/.test(ty)) throw new Error(`unknown transaction type ${JSON.stringify(cell('type'))}`);
              cents = /debit/.test(ty) ? -Math.abs(a) : Math.abs(a);
            } else cents = a;
          } else {
            const d = money(cell('debit'));
            const c = money(cell('credit'));
            if ((d === null) === (c === null)) throw new Error('exactly one of debit and credit must be filled');
            cents = d !== null ? -Math.abs(d) : Math.abs(c ?? 0);
          }
        } catch (err) {
          fail(err instanceof Error ? err.message : String(err));
          continue;
        }
        const desc = [...descCols, ...extra]
          .map((i) => (r.cells[i] ?? '').trim())
          .filter((s) => s !== '')
          .join(' ')
          .replace(/\s+/g, ' ');
        const m = lastFour(cell('account'));
        if (m) masks.add(m);
        const row: ParsedRow = { txnDate: date, amountCents: cents, rawDescription: desc === '' ? 'UNKNOWN' : desc, line: r.line };
        const posted = cols.posted === undefined ? null : parseDate(cell('posted'), dateFormat);
        if (posted && posted !== date) row.postedDate = posted;
        rows.push(row);
      }

      if (layout.foreignAmount && rows.length === 0 && failedRows.length > 0 && failedRows.every((f) => f.reason === foreignReason)) {
        throw new Error(`every row's amount is in the ${layout.foreignAmount.currency} column: this is a ${foreignReason.slice(foreignReason.indexOf('; ') + 2)}`);
      }
      if (masks.size > 1) {
        throw new Error(`this file holds ${masks.size} accounts (ending ${[...masks].sort().join(', ')}); export one account per file so each is ingested into its own account`);
      }
      if (cols.account_type !== undefined && fileKind(t, cols) === undefined && t.rows.length > 0) {
        throw new Error('this file mixes account types (e.g. chequing and card); export one account per file');
      }
      rows.sort((a, b) => a.txnDate.localeCompare(b.txnDate) || (a.line ?? 0) - (b.line ?? 0));
      const first = rows[0]?.txnDate;
      const last = rows[rows.length - 1]?.txnDate;
      const mask = [...masks][0];
      return {
        accountHint: { institution: layout.institution, kind, ...(mask ? { mask } : {}) },
        period: first && last ? { from: first, to: last } : null,
        periodSource: 'derived_from_rows',
        openingBalanceCents: null,
        closingBalanceCents: null,
        rows,
        failedRows,
        warnings,
        reconciliation: 'not_possible',
      };
    },
  };
}
