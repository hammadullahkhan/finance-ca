import { movementsOffFile } from '../../analysis/accounts-not-on-file.js';
import { daysBetween, localDate } from '../../ingest/dates.js';
import { latestBalance } from '../../store/repositories/balances.js';
import { listAccounts } from '../../store/repositories/accounts.js';
import { OWED_KINDS } from '../../types.js';
import { defineTool, ToolError } from '../tool.js';
import { balanceWarning, display, isoDateSchema, noCoverageWarning, redactor } from './shared.js';

/** A balance older than this (about two statement cycles) is not "recent". A setting, not a money figure. */
export const STALE_BALANCE_DAYS = 62;


export const getNetWorthTool = defineTool({
  name: 'get_net_worth',
  description:
    'Returns assets and liabilities by account from the latest balance on or before as_of (statement closing ' +
    'balances and balances stated with upsert_account_facts), plus property values on file, and the total. ' +
    'Accounts closed by as_of, with no balance, or none within the last 62 days before as_of, are listed in excluded_accounts and left ' +
    'out of the total, so a missing account never silently lowers it. accounts_not_on_file lists loan, mortgage and card payments, ' +
    'transfers and investments of the last 12 months whose other side is not stored, so its balance is not in the total.',
  inputSchema: { as_of: isoDateSchema.optional().describe('Defaults to today.') },
  handler: (ctx, a) => {
    const today = localDate(ctx.clock());
    // Balances are recorded figures; net worth on a later date would be a projection, and every account would be
    // excluded as stale, reading as a zero total.
    if (a.as_of !== undefined && a.as_of > today) throw new ToolError(`as_of ${a.as_of} is after today (${today}); net worth is reported from recorded balances only`);
    const asOf = a.as_of ?? today;
    const redact = redactor(ctx, false);
    const assets: Record<string, unknown>[] = [];
    const liabilities: Record<string, unknown>[] = [];
    const excluded: Record<string, unknown>[] = [];
    let total = 0;
    const usedBatches: (string | null)[] = [];
    for (const acct of listAccounts(ctx.db)) {
      const base = { account_id: acct.account_id, kind: acct.kind, nickname: acct.nickname };
      const b = latestBalance(ctx.db, acct.account_id, asOf);
      if (acct.closed_date !== null && acct.closed_date <= asOf) {
        // Only the balance goes: a paid-off mortgage leaves the home, whose value is a fact on the same account.
        excluded.push({ ...base, reason: `closed on ${acct.closed_date}` });
      } else if (!b) {
        excluded.push({ ...base, reason: 'no balance on or before as_of' });
      } else if (daysBetween(b.as_of_date, asOf) > STALE_BALANCE_DAYS) {
        excluded.push({ ...base, reason: 'latest balance is not recent', latest_balance_date: b.as_of_date, latest_balance_cents: b.balance_cents });
      } else {
        const row = { ...base, balance_cents: b.balance_cents, balance_display: display(b.balance_cents), as_of_date: b.as_of_date, source: b.source };
        (OWED_KINDS.includes(acct.kind) || b.balance_cents < 0 ? liabilities : assets).push(row);
        total += b.balance_cents;
        usedBatches.push(b.batch_id);
      }
      const property = ctx.db
        .prepare(`SELECT fact_value, as_of_date FROM account_facts WHERE account_id = ? AND fact_key = 'property_assessed_value_cents'`)
        .get(acct.account_id) as { fact_value: string; as_of_date: string } | undefined;
      if (property && property.as_of_date > asOf) {
        excluded.push({ account_id: acct.account_id, kind: 'property', reason: `the property value on file is dated ${property.as_of_date}, after as_of` });
      } else if (property) {
        const v = Number(property.fact_value);
        assets.push({ account_id: acct.account_id, kind: 'property', balance_cents: v, balance_display: display(v), as_of_date: property.as_of_date, source: 'user_stated' });
        total += v;
      }
    }
    return {
      as_of: asOf,
      assets,
      liabilities,
      total_cents: total,
      total_display: display(total),
      excluded_accounts: excluded,
      accounts_not_on_file: movementsOffFile(ctx.db, asOf, (c) => redact(c).hideText),
      // Nothing included (no accounts, or none with a recent balance): the zero total is unknown, not zero.
      coverage_warning: assets.length + liabilities.length === 0 ? noCoverageWarning() : balanceWarning(ctx, usedBatches),
    };
  },
});
