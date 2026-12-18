/**
 * Figures from a T4 slip or a pay stub (doc 02 `record_income_slip`). A bank
 * statement shows pay after deductions, so gross pay and the tax, CPP and EI
 * taken off it can only come from the user.
 *
 * One record per payer, tax year and, in a household of two, person. Amounts are as printed (positive).
 */
import { sha256 } from '../ingest/natural-key.js';
import type { DB } from '../store/db.js';

export interface IncomeSlip {
  slip_id: string;
  tax_year: number;
  payer: string;
  /** Whose slip, as a label ("me", "spouse"); null when the household has one. */
  person: string | null;
  kind: 't4' | 'pay_stub';
  /** Last day the figures cover: the pay stub's date, or December 31 for a T4. */
  covers_to: string;
  employment_income_cents: number;
  income_tax_deducted_cents: number;
  cpp_cents: number;
  cpp2_cents: number;
  ei_cents: number;
  ppip_cents: number;
  /** Registered pension plan contributions, box 20. */
  rpp_cents: number;
  /** Union dues, box 44. */
  union_dues_cents: number;
}

const COLUMNS = 'slip_id, tax_year, payer, person, kind, covers_to, employment_income_cents, income_tax_deducted_cents, cpp_cents, cpp2_cents, ei_cents, ppip_cents, rpp_cents, union_dues_cents';

/** Payer names differing only in case or spacing are the same payer. */
const folded = (s: string): string => s.normalize('NFC').toUpperCase().replace(/\s+/g, ' ').trim();
export const slipId = (taxYear: number, payer: string, person: string | null = null): string =>
  `slip_${sha256(`${String(taxYear)}|${folded(payer)}${person === null ? '' : `|${folded(person)}`}`).slice(0, 12)}`;

export const getSlip = (db: DB, id: string): IncomeSlip | undefined =>
  db.prepare(`SELECT ${COLUMNS} FROM income_slips WHERE slip_id = ?`).get(id) as IncomeSlip | undefined;

export const listSlips = (db: DB, taxYear: number): IncomeSlip[] =>
  db.prepare(`SELECT ${COLUMNS} FROM income_slips WHERE tax_year = ? ORDER BY employment_income_cents DESC, slip_id`).all(taxYear) as IncomeSlip[];

export function putSlip(db: DB, s: IncomeSlip, now: string): void {
  db.prepare(
    `INSERT OR REPLACE INTO income_slips (${COLUMNS}, updated_at)
     VALUES (@slip_id, @tax_year, @payer, @person, @kind, @covers_to, @employment_income_cents, @income_tax_deducted_cents, @cpp_cents, @cpp2_cents, @ei_cents, @ppip_cents, @rpp_cents, @union_dues_cents, @now)`,
  ).run({ ...s, now });
}

export const deleteSlip = (db: DB, id: string): void => {
  db.prepare(`DELETE FROM income_slips WHERE slip_id = ?`).run(id);
};
