import { latestBalance } from '../../store/repositories/balances.js';
import { listAccounts } from '../../store/repositories/accounts.js';
import { z } from 'zod';
import type { DB } from '../../store/db.js';
import { getFacts } from '../../facts/repository.js';
import { localDate } from '../../ingest/dates.js';
import { defineTool } from '../tool.js';
import { display, nothingStored, NOTHING_STORED_NEXT } from './shared.js';

function statements(db: DB, accountId: string): Record<string, unknown>[] {
  const rows = db
    .prepare(
      `SELECT batch_id, source_path, period_from, period_to, rows_inserted, rows_failed, balance_reconciles FROM ingest_batches
       WHERE account_id = ? ORDER BY period_from, period_to, batch_id`,
    )
    .all(accountId) as { batch_id: string; source_path: string; period_from: string | null; period_to: string | null; rows_inserted: number; rows_failed: number; balance_reconciles: number | null }[];
  return rows.map((r) => ({
    batch_id: r.batch_id,
    source_path: r.source_path,
    period: r.period_from !== null && r.period_to !== null ? { from: r.period_from, to: r.period_to } : null,
    transactions: r.rows_inserted,
    rows_failed: r.rows_failed,
    balance_reconciles: r.balance_reconciles === null ? null : r.balance_reconciles === 1,
  }));
}

export const listAccountsTool = defineTool({
  name: 'list_accounts',
  description:
    'Returns every account with its kind, last 4 digits, latest balance and date, the dates its statements cover, whether ' +
    'any failed to reconcile, and the facts stored with upsert_account_facts. include_statements adds each statement with ' +
    'its batch_id.',
  inputSchema: {
    include_statements: z.boolean().default(false).describe('List each ingested statement of every account: batch_id, file, period, transactions stored.'),
  },
  handler: (ctx, input) => {
    const today = localDate(ctx.clock());
    const stats = ctx.db.prepare(
      `SELECT COUNT(*) AS n, MIN(period_from) AS from_date, MAX(period_to) AS to_date,
              SUM(CASE WHEN balance_reconciles = 0 THEN 1 ELSE 0 END) AS unreconciled
       FROM ingest_batches WHERE account_id = ?`,
    );
    return {
      accounts: listAccounts(ctx.db).map((a) => {
        const s = stats.get(a.account_id) as { n: number; from_date: string | null; to_date: string | null; unreconciled: number | null };
        const bal = latestBalance(ctx.db, a.account_id);
        return {
          account_id: a.account_id,
          institution: a.institution,
          kind: a.kind,
          nickname: a.nickname,
          mask: a.mask,
          currency: a.currency,
          latest_balance_cents: bal?.balance_cents ?? null,
          latest_balance_display: bal ? display(bal.balance_cents) : null,
          latest_balance_date: bal?.as_of_date ?? null,
          statements_ingested: s.n,
          coverage: s.from_date && s.to_date ? { from: s.from_date, to: s.to_date } : null,
          unreconciled_statements: s.unreconciled ?? 0,
          ...(input.include_statements ? { statements: statements(ctx.db, a.account_id) } : {}),
          opened_date: a.opened_date,
          closed_date: a.closed_date,
          // Without this a stored rate or term could be read back only through a write call.
          facts: getFacts(ctx.db, a.account_id, today)
            .filter((f) => !['balance_cents', 'opened_date', 'closed_date'].includes(f.key))
            .map((f) => ({ key: f.key, value: f.value, as_of_date: f.as_of_date, staleness_days: f.staleness_days })),
        };
      }),
      // An empty list alone reads as "you have no accounts"; in a new data folder it means nothing is loaded yet.
      ...(ctx.config.storageWarning === null ? {} : { storage_warning: ctx.config.storageWarning }),
      ...(nothingStored(ctx) ? { nothing_stored: `no statement has been ingested yet; ${NOTHING_STORED_NEXT}` } : {}),
    };
  },
});
