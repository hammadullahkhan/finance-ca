/**
 * TD credit card (Visa) PDF statement (doc 04 §3, task 4.2).
 *
 * Reads the text layer prepared by src/ingest/pdf/layout.ts. Assumed layout:
 *   STATEMENT PERIOD: <Month D, YYYY> to <Month D, YYYY>
 *   PREVIOUS STATEMENT BALANCE  $x       (amount owing → negative)
 *   NEW BALANCE                 $x
 *   <MON D> <MON D> <description> [-]$amount   (purchases positive, credits "-")
 * Lines under a transaction that are not themselves transactions (foreign
 * currency notes, column headers repeated on later pages) are ignored.
 * Transaction dates carry no year: it comes from the statement period, so a
 * December–January statement dates each row correctly.
 *
 * Format status: PROVISIONAL — from memory, not checked against a real TD
 * statement. Confirm with a real (altered) statement before trusting it.
 */
import { parseCents } from '../../money.js';
import { isoDate } from '../dates.js';
import type { PdfLine } from '../pdf/layout.js';
import type { FailedRow, ParsedRow, ParserWarning, StatementParser } from '../types.js';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const monthIndex = (name: string): number => MONTHS.indexOf(name.slice(0, 3).toUpperCase()) + 1;

const LONG_DATE = /([A-Za-z]+)\.? (\d{1,2}), (\d{4})/;
const PERIOD = new RegExp(`STATEMENT PERIOD:?\\s*${LONG_DATE.source}\\s*(?:to|-)\\s*${LONG_DATE.source}`, 'i');
const SHORT_DATE = /^([A-Z]{3})\.? (\d{1,2})$/i;
const AMOUNT = /^(-)?\s*\$?\s*([\d,]+\.\d{2})\s*(CR)?$/i;

function longDate(m: string[], at: number): string | null {
  const mon = monthIndex(m[at] ?? '');
  return mon > 0 ? isoDate(Number(m[at + 2]), mon, Number(m[at + 1])) : null;
}

/** Signed cents as printed: purchases positive, credits with "-" or "CR". */
function printed(text: string): number | null {
  const m = AMOUNT.exec(text.trim());
  if (!m) return null;
  const cents = parseCents((m[2] ?? '').replace(/,/g, ''));
  return m[1] || m[3] ? -cents : cents;
}

/** A row's "MON D" in the statement year that keeps it inside (or just before) the period. */
function rowDate(text: string, period: { from: string; to: string }): string | null {
  const m = SHORT_DATE.exec(text.trim());
  const mon = m ? monthIndex(m[1] ?? '') : 0;
  if (!m || mon === 0) return null;
  const endYear = Number(period.to.slice(0, 4));
  const d = isoDate(endYear, mon, Number(m[2]));
  if (d !== null && d <= period.to) return d;
  return isoDate(endYear - 1, mon, Number(m[2]));
}

const balanceOn = (lines: PdfLine[], label: RegExp): number | null => {
  const line = lines.find((l) => label.test(l.cells[0]?.text ?? ''));
  const last = line?.cells[line.cells.length - 1]?.text;
  return last === undefined ? null : printed(last);
};

export const tdCreditCardPdf: StatementParser = {
  id: 'td-credit-card-pdf',
  version: 1,
  institution: 'TD',
  format: 'credit_card_pdf',

  detect(input) {
    if (!input.pdf) return { confidence: 0, reason: 'not a PDF with a text layer' };
    const text = input.pdf.lines.map((l) => l.text).join('\n');
    if (input.pdf.lines.length === 0) return { confidence: 0, reason: 'PDF has no text layer (scanned?); OCR is not supported' };
    const td = /\bTD\b/.test(text);
    const card = /PREVIOUS STATEMENT BALANCE/i.test(text) && PERIOD.test(text);
    if (td && card) return { confidence: 0.9, reason: 'TD card statement headings' };
    if (card) return { confidence: 0.4, reason: 'card statement headings, bank not named' };
    return { confidence: 0, reason: 'not a TD card statement' };
  },

  parse(input) {
    const lines = input.pdf?.lines;
    if (!lines || lines.length === 0) throw new Error('the PDF has no text layer (a scan?); OCR is not supported');
    const text = lines.map((l) => l.text).join('\n');
    const pm = PERIOD.exec(text);
    const from = pm ? longDate([...pm], 1) : null;
    const to = pm ? longDate([...pm], 4) : null;
    if (!from || !to) throw new Error('no STATEMENT PERIOD line: cannot date the transactions');
    const period = { from, to };

    const warnings: ParserWarning[] = [];
    const failedRows: FailedRow[] = [];
    const rows: ParsedRow[] = [];
    lines.forEach((l, i) => {
      const [c0, c1] = l.cells;
      // A transaction row starts with a short date; anything else is a heading, note or total.
      if (!c0 || !/^[A-Z]{3}\.? \d{1,2}$/i.test(c0.text.trim())) return;
      const line = i + 1;
      const fail = (reason: string): void => {
        failedRows.push({ line, raw: l.text, reason });
      };
      const txn = rowDate(c0.text, period);
      const posted = c1 ? rowDate(c1.text, period) : null;
      const amountCell = l.cells[l.cells.length - 1];
      if (!txn) return fail(`invalid transaction date ${JSON.stringify(c0.text)}`);
      if (!posted || l.cells.length < 4 || !amountCell) return fail('expected transaction date, posting date, description, amount');
      const amt = printed(amountCell.text);
      if (amt === null) return fail(`invalid amount ${JSON.stringify(amountCell.text)}`);
      const desc = l.cells
        .slice(2, -1)
        .map((c) => c.text)
        .join(' ')
        .trim();
      // Statement: purchases positive. Ours: money out negative.
      const row: ParsedRow = { txnDate: txn, amountCents: 0 - amt, rawDescription: desc, line };
      if (posted !== txn) row.postedDate = posted;
      rows.push(row);
    });

    const prev = balanceOn(lines, /^PREVIOUS (STATEMENT )?BALANCE/i);
    const next = balanceOn(lines, /^NEW BALANCE/i);
    if (prev === null) warnings.push({ code: 'missing_opening_balance', message: 'No PREVIOUS STATEMENT BALANCE line was found.' });
    if (next === null) warnings.push({ code: 'missing_closing_balance', message: 'No NEW BALANCE line was found.' });
    const mask = /Account(?: Number)?:?\s*(?:[X*\d]{4}\s*){3}(\d{4})/i.exec(text)?.[1];

    return {
      accountHint: { institution: 'TD', kind: 'credit_card', ...(mask ? { mask } : {}) },
      period,
      periodSource: 'statement',
      // Amounts owing are liabilities: negative (doc 04 §2).
      openingBalanceCents: prev === null ? null : 0 - prev, // 0 - x, not -x: never -0
      closingBalanceCents: next === null ? null : 0 - next,
      rows,
      failedRows,
      warnings,
    };
  },
};
