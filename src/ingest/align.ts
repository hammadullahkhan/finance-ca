/**
 * Which rows of a file are already stored, proved by its running balance
 * (doc 02 "Period overlap").
 *
 * A card download is cut by posting date but lists purchase dates, so a file
 * fetched mid-cycle and the full cycle fetched later disagree on the days near
 * the cut: whole days cannot be compared. The balance can: a file's rows, in
 * posting order, pass through a balance after each one. Where they pass through
 * a stored file's opening and closing balance, with exactly its rows between,
 * that stretch is the stored file. Where they only open inside it or close
 * inside it, the stretch up to its closing (or from its opening) balance is its
 * end (or beginning).
 *
 * Nothing is guessed. Equal balances can be a coincidence (a card paid to zero
 * every month, or another card also at zero), so a stretch must also leave
 * over only rows that belong outside it by date, and be the only one that
 * fits by date and amount, whatever the descriptions say. Otherwise the result
 * is null and the file is refused as before.
 */
import { addDays } from './dates.js';
import { MAX_CYCLE_OVERLAP_DAYS } from './continues.js';
import { batchRows, type BatchRow, type HeldRow } from '../store/repositories/batches.js';
import type { DB } from '../store/db.js';
import { normalizeDescription } from './natural-key.js';
import type { ParseResult, ParsedRow } from './types.js';

/** Stretch [from, to) of the file's rows that a stored batch also holds. `ids` pairs each with its stored row. */
interface Stretch {
  from: number;
  to: number;
  ids: string[];
}

/** A stretch the balances allow: rows [from, to) are all of the stored file, its end, or its start. */
interface Span {
  from: number;
  to: number;
  part: 'all' | 'end' | 'start';
}

const looseOf = (date: string, cents: number): string => `${date}|${String(cents)}`;
const tupleOf = (date: string, cents: number, raw: string): string => `${looseOf(date, cents)}|${normalizeDescription(raw)}`;

/**
 * File positions already stored, with the id of the stored transaction; null
 * when the balances do not settle every overlapping batch.
 */
export function alignWithStored(db: DB, parsed: ParseResult, batches: readonly BatchRow[]): Map<number, string> | null {
  const { openingBalanceCents: opening, closingBalanceCents: closing, rows } = parsed;
  if (opening === null || closing === null || parsed.failedRows.length > 0 || rows.length === 0) return null;
  // balanceAt[i]: after the first i rows. The parsers return rows in the order the balance runs.
  const balanceAt = [opening];
  for (const r of rows) balanceAt.push((balanceAt[balanceAt.length - 1] ?? 0) + r.amountCents);
  if (balanceAt[rows.length] !== closing) return null;
  if (rows.some((r, i) => r.balanceCents !== undefined && r.balanceCents !== balanceAt[i + 1])) return null;

  const stored = new Map<number, string>();
  const used = new Set<string>();
  for (const b of batches) {
    if (b.balance_reconciles !== 1 || b.rows_failed > 0 || b.opening_balance_cents === null || b.closing_balance_cents === null) return null;
    const stretch = onlyStretch(rows, balanceAt, batchRows(db, b.batch_id), b.opening_balance_cents, b.closing_balance_cents);
    if (!stretch) return null;
    for (const [k, id] of stretch.ids.entries()) {
      const at = stretch.from + k;
      const before = stored.get(at);
      // Two stored files can hold the same row; the same place in this file cannot be two different ones.
      if (before !== undefined ? before !== id : used.has(id)) return null;
      stored.set(at, id);
      used.add(id);
    }
  }
  return stored;
}

function onlyStretch(rows: readonly ParsedRow[], balanceAt: readonly number[], held: readonly HeldRow[], open: number, close: number): Stretch | null {
  const n = rows.length;
  const size = held.length;
  if (size === 0) return null;
  // The whole stored file inside this one; this file starting inside it (or where it ends); this file ending inside it
  // (or where it begins). An end of the stretch that is not an end of this file must be an end of the stored one.
  const spans: Span[] = [];
  for (let s = 0; s + size <= n; s++) if (balanceAt[s] === open && balanceAt[s + size] === close) spans.push({ from: s, to: s + size, part: 'all' });
  for (let i = 0; i <= n; i++) {
    if (balanceAt[i] === close && i < size) spans.push({ from: 0, to: i, part: 'end' });
    if (balanceAt[i] === open && n - i < size) spans.push({ from: i, to: n, part: 'start' });
  }

  const heldFrom = held[0]?.txn_date ?? '';
  const heldTo = held[size - 1]?.txn_date ?? '';
  const dates = rows.map((r) => r.txnDate).sort();
  const fileFrom = dates[0] ?? '';
  const fileTo = dates[n - 1] ?? '';
  const before = (date: string, edge: string): boolean => date <= addDays(edge, MAX_CYCLE_OVERLAP_DAYS);
  const after = (date: string, edge: string): boolean => date >= addDays(edge, -MAX_CYCLE_OVERLAP_DAYS);

  const pair = ({ from, to, part }: Span, heldKey: (h: HeldRow) => string, rowKey: (r: ParsedRow) => string): Stretch | null => {
    const left = new Map<string, HeldRow[]>();
    for (const h of held) left.set(heldKey(h), [...(left.get(heldKey(h)) ?? []), h]);
    const ids: string[] = [];
    for (const row of rows.slice(from, to)) {
      const h = left.get(rowKey(row))?.shift();
      if (!h) return null;
      ids.push(h.id);
    }
    // Rows left over on each side were posted before the stretch or after it, at most a few days from its edge.
    if (!rows.slice(0, from).every((r) => before(r.txnDate, heldFrom)) || !rows.slice(to).every((r) => after(r.txnDate, heldTo))) return null;
    const unpaired = [...left.values()].flat();
    if (!unpaired.every((h) => (part === 'end' ? before(h.txn_date, fileFrom) : after(h.txn_date, fileTo)))) return null;
    // A zero balance proves little by itself, so then no row left over here may look like one left over there.
    if (part !== 'all' && (part === 'end' ? close : open) === 0) {
      const over = new Set(unpaired.map((h) => looseOf(h.txn_date, h.amount_cents)));
      if (rows.some((r, i) => (i < from || i >= to) && over.has(looseOf(r.txnDate, r.amountCents)))) return null;
    }
    return { from, to, ids };
  };

  const loose = spans.filter((s) => pair(s, (h) => looseOf(h.txn_date, h.amount_cents), (r) => looseOf(r.txnDate, r.amountCents)));
  const only = loose[0];
  if (loose.length !== 1 || !only) return null;
  const heldTuple = (h: HeldRow): string => tupleOf(h.txn_date, h.amount_cents, h.raw_description);
  const found = pair(only, heldTuple, (r) => tupleOf(r.txnDate, r.amountCents, r.rawDescription));
  if (!found) return null;
  // Identical purchases of one day, some in this file and some not: which stored one is which cannot be told, and a
  // wrong pick would surface when one of the files is removed or replaced.
  const ids = new Set(found.ids);
  const taken = new Set(held.filter((h) => ids.has(h.id)).map(heldTuple));
  return held.some((h) => !ids.has(h.id) && taken.has(heldTuple(h))) ? null : found;
}
