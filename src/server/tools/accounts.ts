import { latestBalance } from '../../store/repositories/balances.js';
import { listAccounts } from '../../store/repositories/accounts.js';
import { defineTool } from '../tool.js';
import { display } from './shared.js';

export const listAccountsTool = defineTool({
  name: 'list_accounts',
  description:
    'Returns every known account with its institution, kind, last-4 mask, latest statement balance and date, how many ' +
    'statements have been ingested, the date range they cover, and whether any of them failed to reconcile.',
  inputSchema: {},
  handler: (ctx) => {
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
        };
      }),
    };
  },
});
