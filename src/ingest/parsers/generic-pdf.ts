/**
 * General PDF statement reader: for a bank or card PDF no dedicated parser knows (doc 04 §3.2, "General reader").
 *
 * Reads the text layer prepared by src/ingest/pdf/layout.ts the way a person would: the statement period, the opening
 * and closing balance by their labels, and every line that starts with a date and ends with amounts. Columns are named
 * by the table header above them (withdrawals, deposits, amount, balance); where a running balance is printed, it
 * decides each row's sign.
 *
 * Safety: it is a guess at an unknown layout, so it keeps a statement only when the guess is proven. parse() refuses
 * the whole file unless opening + every row = closing, to the cent; a missed row, a flipped sign or a misread amount
 * almost always breaks that sum. Every bank-specific parser outranks it (lower detection confidence), and its rows
 * must fall inside the printed period.
 */
import { formatCents, parseStatementAmount, sumCents } from '../../money.js';
import type { AccountKind, Institution, IsoDate, StatementFormat } from '../../types.js';
import { addDays, isoDate } from '../dates.js';
import type { PdfCell, PdfLine } from '../pdf/layout.js';
import type { FailedRow, ParsedRow, ParseResult, ParserInput, ParserWarning, StatementParser } from '../types.js';

/** Below every bank parser that recognizes its file (0.9), above the point where the user is asked (0.6). */
const CONFIDENCE = 0.65;
/** A card row's purchase date may come a few weeks before the period printed, which runs by posting date. */
const DAYS_BEFORE_PERIOD = 31; // not-a-figure: days

const BANKS: readonly [Institution, RegExp][] = [
  ['TD', /\bTD\b|Toronto-Dominion/],
  ['RBC', /\bRBC\b|Royal Bank/i],
  ['BMO', /\bBMO\b|Bank of Montreal/i],
  ['Scotiabank', /Scotiabank|Bank of Nova Scotia/i],
  ['CIBC', /\bCIBC\b/],
  ['Tangerine', /\bTangerine\b/i],
];

const CARD = /credit card|\bvisa\b|mastercard|american express|\bamex\b|minimum payment|credit limit|payment due date/i;

/** A two-digit year on a statement is this century. */
const CENTURY = 2000; // not-a-figure: a year
/** Any leap year: only whether a cell can be a date is asked, and February 29 is one. */
const LEAP_YEAR = 2000; // not-a-figure: a year

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const mon = (name: string): number => MONTHS.indexOf(name.slice(0, 3).toUpperCase()) + 1;
const MON = '(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|SEPT|OCT|NOV|DEC)[A-Z]*\\.?';

/** Dates a period line can hold: "March 5, 2026", "Mar 5 2026", "5 March 2026", "2026-03-05". */
const FULL_DATE = new RegExp(`${MON}\\s+(\\d{1,2}),?\\s+(\\d{4})|(\\d{1,2})\\s+${MON}\\s+(\\d{4})|(\\d{4})-(\\d{2})-(\\d{2})`, 'gi');
/** "Mar 5 to Apr 4, 2026": the year printed once, at the end. */
const SHORT_RANGE = new RegExp(`${MON}\\s+(\\d{1,2})\\s*(?:to|-|–|through)\\s*${MON}\\s+(\\d{1,2}),?\\s+(\\d{4})`, 'i');

const OPENING = /^(opening|previous|starting|beginning|last statement)( statement)? balance|^balance (forward|brought forward|from previous)/i;
const CLOSING = /^(closing|new|ending)( statement)? balance|^(total )?balance (at end|owing|due)|^total new balance/i;
/** Lines that print a total, a limit or a rate, never one transaction. */
const NOT_A_ROW = /\b(totals?|subtotals?|balance|minimum payment|credit limit|available credit|interest rate|annual|payment due|points)\b/i;

const HEADERS: readonly [Role, RegExp][] = [
  ['out', /withdraw|debit|cheques|paid out|charges|amounts? taken/i],
  ['in', /deposit|credits?\b|paid in|amounts? added/i],
  ['balance', /balance/i],
  ['amount', /amount/i],
];
type Role = 'out' | 'in' | 'balance' | 'amount';

interface Column {
  role: Role;
  centre: number;
}

/** A printed amount, with or without a dollar sign: "1,234.56", "-12.00", "(12.00)", "12.00-", "12.00 CR", "1 234,56". */
function amountOf(text: string): number | null {
  const t = text.trim();
  if (!/\d[.,]\d{2}\b/.test(t) || /[A-BD-QS-Z]/i.test(t.replace(/\b(CR|DR)\b/i, ''))) return null;
  const credit = /\bCR\b/i.test(t);
  const debit = /\bDR\b/i.test(t);
  try {
    const cents = parseStatementAmount(t.replace(/\b(CR|DR)\b/i, '').trim());
    if (credit && cents > 0) return 0 - cents;
    if (debit && cents < 0) return 0 - cents;
    return cents;
  } catch {
    return null;
  }
}

/** Every date a cell's text can be, the year taken from the period when it is not printed. */
function datesOf(text: string, years: readonly number[]): IsoDate[] {
  const t = text.trim().replace(/\s+/g, ' ');
  const out: (IsoDate | null)[] = [];
  let m: RegExpExecArray | null;
  if ((m = new RegExp(`^${MON} (\\d{1,2})(?:,? (\\d{4}))?$`, 'i').exec(t))) {
    for (const y of m[3] ? [Number(m[3])] : years) out.push(isoDate(y, mon(m[1] ?? ''), Number(m[2])));
  } else if ((m = new RegExp(`^(\\d{1,2}) ${MON}(?:,? (\\d{4}))?$`, 'i').exec(t))) {
    for (const y of m[3] ? [Number(m[3])] : years) out.push(isoDate(y, mon(m[2] ?? ''), Number(m[1])));
  } else if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t))) {
    out.push(isoDate(Number(m[1]), Number(m[2]), Number(m[3])));
  } else if ((m = /^(\d{1,2})[/-](\d{1,2})(?:[/-](\d{2}|\d{4}))?$/.exec(t))) {
    // 03/05 is March 5 or 3 May: both are kept, and the period decides.
    const ys = m[3] ? [m[3].length === 2 ? CENTURY + Number(m[3]) : Number(m[3])] : years;
    for (const y of ys) out.push(isoDate(y, Number(m[1]), Number(m[2])), isoDate(y, Number(m[2]), Number(m[1])));
  }
  return [...new Set(out.filter((d): d is IsoDate => d !== null))];
}

const isDateCell = (c: PdfCell | undefined): boolean => c !== undefined && datesOf(c.text, [LEAP_YEAR]).length > 0;

function fullDate(m: RegExpMatchArray, at: number): IsoDate | null {
  if (m[at]) return isoDate(Number(m[at + 2]), mon(m[at]), Number(m[at + 1]));
  if (m[at + 3]) return isoDate(Number(m[at + 5]), mon(m[at + 4] ?? ''), Number(m[at + 3]));
  return isoDate(Number(m[at + 6]), Number(m[at + 7]), Number(m[at + 8]));
}

/** The statement period: a line naming it, or the first line holding two full dates in order. */
function periodOf(lines: readonly PdfLine[]): { from: IsoDate; to: IsoDate } | null {
  const ordered = [...lines].sort((a, b) => Number(/period|statement from|from/i.test(b.text)) - Number(/period|statement from|from/i.test(a.text)));
  for (const l of ordered) {
    const short = SHORT_RANGE.exec(l.text);
    if (short) {
      const y = Number(short[5]);
      const to = isoDate(y, mon(short[3] ?? ''), Number(short[4]));
      const startMonth = mon(short[1] ?? '');
      const from = isoDate(startMonth > mon(short[3] ?? '') ? y - 1 : y, startMonth, Number(short[2]));
      if (from && to && from <= to) return { from, to };
    }
    const found = [...l.text.matchAll(FULL_DATE)].map((m) => fullDate(m, 1)).filter((d): d is IsoDate => d !== null);
    if (found.length >= 2 && found[0] !== undefined && found[1] !== undefined && found[0] < found[1]) return { from: found[0], to: found[1] };
  }
  return null;
}

const bankOf = (text: string): Institution => BANKS.find(([, re]) => re.test(text))?.[0] ?? 'Other';

/**
 * Card, savings or chequing, from the lines above the first transaction: a payment to a card, or a transfer to
 * chequing, is printed in a bank account's rows and says nothing about the account itself.
 */
function kindOf(lines: readonly PdfLine[]): AccountKind {
  const first = lines.findIndex((l) => isDateCell(l.cells[0]) && trailingAmounts(l.cells).length > 0);
  const head = (first < 0 ? lines : lines.slice(0, first)).map((l) => l.text).join('\n');
  if (CARD.test(head)) return 'credit_card';
  return /savings/i.test(head) && !/chequing|checking/i.test(head) ? 'savings' : 'chequing';
}

/** Last 4 digits of the account or card number printed after its label (rule 8: never more). */
function maskOf(text: string): string | undefined {
  const run = /(?:account|card)(?: number| no\.?| #| ending in)?:?\s*([X*•\d][X*•\d -]{2,30}\d)\b/i.exec(text)?.[1];
  const digits = run?.replace(/\D/g, '') ?? '';
  return digits.length >= 4 ? digits.slice(-4) : undefined;
}

/** Money cells at the end of a line, right to left until a cell that is not an amount. */
function trailingAmounts(cells: readonly PdfCell[]): { cell: PdfCell; cents: number }[] {
  const out: { cell: PdfCell; cents: number }[] = [];
  for (let i = cells.length - 1; i >= 0; i--) {
    const c = cells[i];
    const cents = c ? amountOf(c.text) : null;
    if (!c || cents === null) break;
    out.unshift({ cell: c, cents });
  }
  return out;
}

const centre = (c: { x: number; right: number }): number => (c.x + c.right) / 2;

/** The column a printed amount sits under: the header cell whose centre is nearest. */
function roleOf(cell: PdfCell, columns: readonly Column[]): Role | null {
  let best: Column | null = null;
  for (const col of columns) if (!best || Math.abs(col.centre - centre(cell)) < Math.abs(best.centre - centre(cell))) best = col;
  return best?.role ?? null;
}

/** Balance lines by label: every candidate, in order, so the pair that adds up can be chosen. */
function labelled(lines: readonly PdfLine[], label: RegExp): number[] {
  const out: number[] = [];
  for (const l of lines) {
    const words = l.cells.filter((c) => amountOf(c.text) === null && !isDateCell(c)).map((c) => c.text).join(' ');
    if (!label.test(words.trim()) && !label.test(l.text.replace(/^\S+ \d{1,2},? /, ''))) continue;
    const last = trailingAmounts(l.cells).pop();
    if (last) out.push(last.cents);
  }
  return out;
}

function read(input: ParserInput, format: StatementFormat): ParseResult {
  const lines = input.pdf?.lines ?? [];
  if (lines.length === 0) throw new Error('the PDF has no text layer (a scan?); OCR is not supported');
  const text = lines.map((l) => l.text).join('\n');
  const kind = kindOf(lines);
  const card = kind === 'credit_card';
  if (format !== (card ? 'credit_card_pdf' : 'chequing_pdf')) throw new Error(`this is a ${card ? 'credit card' : 'bank account'} statement, not ${format}`);
  const period = periodOf(lines);
  if (!period) throw new Error('no statement period was found, so the transactions cannot be dated');
  const years = [...new Set([Number(period.from.slice(0, 4)), Number(period.to.slice(0, 4))])];
  // A bank account lists only the period's days; a card's purchase dates can come before its posting period.
  const earliest = card ? addDays(period.from, -DAYS_BEFORE_PERIOD) : period.from;
  const inPeriod = (d: IsoDate): boolean => d >= earliest && d <= period.to;

  const warnings: ParserWarning[] = [];
  const failedRows: FailedRow[] = [];
  const rows: (ParsedRow & { balance?: number; role?: Role | null; printed: number })[] = [];
  let columns: Column[] = [];
  let lastDate: IsoDate | null = null;
  const tableBalance: { opening: number | null; closing: number | null } = { opening: null, closing: null };

  lines.forEach((l, i) => {
    const line = i + 1;
    const words = l.cells.filter((c) => amountOf(c.text) === null);
    // A table header: two or more column names on one line, and no amounts.
    const heads = words.flatMap((c) => HEADERS.filter(([, re]) => re.test(c.text)).slice(0, 1).map(([role]) => ({ role, centre: centre(c) })));
    if (heads.length >= 2 && trailingAmounts(l.cells).length === 0) {
      columns = heads;
      return;
    }
    const amounts = trailingAmounts(l.cells);
    const lead = l.cells[0];
    const dated = lead !== undefined && isDateCell(lead) ? datesOf(lead.text, years).filter(inPeriod) : null;
    if (dated !== null && dated.length > 1) {
      failedRows.push({ line, raw: l.text, reason: `the date ${JSON.stringify(lead?.text)} can be read more than one way` });
      return;
    }
    if (dated !== null && dated.length === 0) {
      failedRows.push({ line, raw: l.text, reason: `the date ${JSON.stringify(lead?.text)} is outside the statement period` });
      return;
    }
    const date = dated?.[0] ?? null;
    if (date !== null) lastDate = date;
    if (amounts.length === 0) return;
    // Under a date, a line with amounts and no date of its own is another transaction of that day.
    const rowDate = date ?? (columns.length > 0 ? lastDate : null);
    if (rowDate === null) return;
    const skip = date === null ? 0 : isDateCell(l.cells[1]) ? 2 : 1;
    const posted = skip === 2 && l.cells[1] ? datesOf(l.cells[1].text, years).filter((d) => d >= earliest && d <= addDays(period.to, DAYS_BEFORE_PERIOD)) : [];
    const desc = l.cells
      .slice(skip, l.cells.length - amounts.length)
      .map((c) => c.text)
      .join(' ')
      .trim();
    if (OPENING.test(desc)) {
      tableBalance.opening ??= amounts[amounts.length - 1]?.cents ?? null;
      return;
    }
    if (CLOSING.test(desc)) {
      tableBalance.closing = amounts[amounts.length - 1]?.cents ?? null;
      return;
    }
    if (desc === '' || (date === null && NOT_A_ROW.test(desc)) || NOT_A_ROW.test(desc.split(' ')[0] ?? '')) return;
    const roles = amounts.map((a) => ({ ...a, role: columns.length > 0 ? roleOf(a.cell, columns) : null }));
    const balance = roles.length > 1 ? roles.find((r) => r.role === 'balance') ?? roles[roles.length - 1] : roles.find((r) => r.role === 'balance');
    const moves = roles.filter((r) => r !== balance);
    const move = moves[0];
    if (moves.length === 0) return; // a balance alone: the day's closing balance, not a transaction
    if (moves.length !== 1 || !move) {
      failedRows.push({ line, raw: l.text, reason: 'more than one amount besides the balance' });
      return;
    }
    const row: ParsedRow & { balance?: number; role?: Role | null; printed: number } = { txnDate: rowDate, amountCents: 0, rawDescription: desc, line, role: move.role, printed: move.cents };
    if (balance) row.balance = balance.cents;
    const p = posted[0];
    if (posted.length === 1 && p !== undefined && p !== rowDate) row.postedDate = p;
    rows.push(row);
  });

  // Each row's sign. A printed running balance decides it; otherwise its column; on a card, purchases print positive.
  const openingCandidates = [...labelled(lines, OPENING), ...(tableBalance.opening === null ? [] : [tableBalance.opening])].map((c) => (card ? 0 - c : c));
  const closingCandidates = [...labelled(lines, CLOSING), ...(tableBalance.closing === null ? [] : [tableBalance.closing])].map((c) => (card ? 0 - c : c));
  let previous = openingCandidates[0] ?? null;
  const out: ParsedRow[] = [];
  for (const r of rows) {
    const size = Math.abs(r.printed);
    let cents: number | null = null;
    if (r.balance !== undefined && previous !== null) {
      const runningBalance = card ? 0 - r.balance : r.balance;
      const delta = runningBalance - previous;
      if (Math.abs(delta) === size) cents = delta;
    }
    if (cents === null) {
      if (r.role === 'out') cents = 0 - size;
      else if (r.role === 'in') cents = size;
      else if (card) cents = 0 - r.printed;
      else if (r.printed < 0) cents = r.printed;
    }
    if (r.balance !== undefined) previous = card ? 0 - r.balance : r.balance;
    else if (previous !== null && cents !== null) previous += cents;
    if (cents === null) {
      failedRows.push({ line: r.line ?? 0, raw: r.rawDescription, reason: 'cannot tell whether the amount went in or out: no column heading or running balance' });
      continue;
    }
    const row: ParsedRow = { txnDate: r.txnDate, amountCents: cents, rawDescription: r.rawDescription };
    if (r.line !== undefined) row.line = r.line;
    if (r.postedDate !== undefined) row.postedDate = r.postedDate;
    if (r.balance !== undefined) row.balanceCents = card ? 0 - r.balance : r.balance;
    out.push(row);
  }

  // The gate: keep the statement only if an opening and a closing balance printed on it bracket every row exactly.
  const total = sumCents(out.map((r) => r.amountCents));
  const pair = openingCandidates.flatMap((o) => closingCandidates.map((c) => ({ o, c }))).find(({ o, c }) => o + total === c);
  if (openingCandidates.length === 0 || closingCandidates.length === 0) {
    throw new Error(
      `no ${openingCandidates.length === 0 ? 'opening' : 'closing'} balance was found. The general PDF reader keeps a statement only when its rows add up from the opening to the closing balance; nothing was stored`,
    );
  }
  if (!pair) {
    const o = openingCandidates[0] ?? 0;
    const c = closingCandidates[0] ?? 0;
    throw new Error(
      `${String(out.length)} transactions were found, but the opening balance ${formatCents(o)} plus their total ${formatCents(total)} is ${formatCents(o + total)}, not the closing balance ${formatCents(c)}` +
        `${failedRows.length > 0 ? `; ${String(failedRows.length)} lines could not be read` : ''}. The general PDF reader keeps a statement only when it adds up, so nothing was stored. ` +
        "The bank's CSV or OFX download of the same months can be read instead",
    );
  }
  const mask = maskOf(text);
  warnings.push({ code: 'general_pdf_reader', message: 'Read by the general PDF reader (no parser for this layout); kept because it adds up exactly.' });
  return {
    accountHint: { institution: bankOf(text), kind, ...(mask ? { mask } : {}) },
    period,
    periodSource: 'statement',
    openingBalanceCents: pair.o,
    closingBalanceCents: pair.c,
    rows: out,
    failedRows,
    warnings,
  };
}

function detect(input: ParserInput, format: StatementFormat): { confidence: number; reason: string } {
  const lines = input.pdf?.lines;
  if (!lines || lines.length === 0) return { confidence: 0, reason: 'not a PDF with a text layer' };
  const card = kindOf(lines) === 'credit_card';
  if (card !== (format === 'credit_card_pdf')) return { confidence: 0, reason: card ? 'a card statement' : 'not a card statement' };
  const dated = lines.filter((l) => isDateCell(l.cells[0]) && trailingAmounts(l.cells).length > 0).length;
  const balances = lines.some((l) => OPENING.test(l.text) || OPENING.test(l.cells[0]?.text ?? '')) && lines.some((l) => CLOSING.test(l.text) || CLOSING.test(l.cells[0]?.text ?? ''));
  if (periodOf(lines) && balances && dated > 0) return { confidence: CONFIDENCE, reason: 'a statement period, balances and dated rows' };
  return { confidence: 0.3, reason: 'a PDF without a statement period, balances or dated rows' };
}

const general = (id: string, format: StatementFormat): StatementParser => ({
  id,
  version: 1,
  institution: 'Other',
  format,
  generic: true,
  detect: (input) => detect(input, format),
  parse: (input) => read(input, format),
});

export const genericChequingPdf = general('general-chequing-pdf', 'chequing_pdf');
export const genericCreditCardPdf = general('general-credit-card-pdf', 'credit_card_pdf');
