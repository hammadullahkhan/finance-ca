/**
 * Month-end balances inside a statement period, derived from its closing
 * balance: the balance at the end of a month is the closing balance minus
 * every amount dated after that day. Independent of row order and of any
 * running-balance column, so it works for every format with a closing
 * balance. Only call it for a batch that reconciles: a failed reconciliation
 * means rows may be missing, and every derived figure would inherit the gap.
 */
import { addDays, addMonths, monthsBetween } from './dates.js';
import { sumCents } from '../money.js';
import type { DateRange, IsoDate } from '../types.js';

export function monthEndBalances(period: DateRange, closingCents: number, rows: readonly { txnDate: IsoDate; amountCents: number }[]): { date: IsoDate; balanceCents: number }[] {
  const out: { date: IsoDate; balanceCents: number }[] = [];
  for (const month of monthsBetween(period.from, period.to)) {
    const end = addDays(addMonths(`${month}-01`, 1), -1);
    // The period's own last day already has the printed closing balance; before `from` the file says nothing.
    if (end < period.from || end >= period.to) continue;
    out.push({ date: end, balanceCents: closingCents - sumCents(rows.filter((r) => r.txnDate > end).map((r) => r.amountCents)) });
  }
  return out;
}
