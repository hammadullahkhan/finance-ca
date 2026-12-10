import type { DB } from '../db.js';
import type { IsoDate } from '../../types.js';
import { assertCents } from '../../money.js';

export interface BalanceRow {
  account_id: string;
  as_of_date: IsoDate;
  balance_cents: number;
  source: 'statement' | 'statement_month_end' | 'user_stated';
  batch_id: string | null;
}

export function upsertStatementBalance(
  db: DB,
  accountId: string,
  asOf: IsoDate,
  cents: number,
  batchId: string,
  source: 'statement' | 'statement_month_end' = 'statement',
): void {
  assertCents(cents, 'balance');
  db.prepare(
    `INSERT INTO balances (account_id, as_of_date, balance_cents, source, batch_id)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(account_id, as_of_date, source) DO UPDATE SET balance_cents = excluded.balance_cents, batch_id = excluded.batch_id`,
  ).run(accountId, asOf, cents, source, batchId);
}

export function latestBalance(db: DB, accountId: string, asOf?: IsoDate): BalanceRow | undefined {
  return db
    .prepare(
      `SELECT * FROM balances WHERE account_id = ? AND (? IS NULL OR as_of_date <= ?)
       ORDER BY as_of_date DESC, CASE source WHEN 'statement' THEN 0 WHEN 'statement_month_end' THEN 1 ELSE 2 END LIMIT 1`,
    )
    .get(accountId, asOf ?? null, asOf ?? null) as BalanceRow | undefined;
}
