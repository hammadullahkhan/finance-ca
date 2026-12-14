import { movementsOffFile } from '../../analysis/accounts-not-on-file.js';
import { daysBetween, localDate } from '../../ingest/dates.js';
import { latestBalance } from '../../store/repositories/balances.js';
import { listAccounts } from '../../store/repositories/accounts.js';
import { OWED_KINDS, type AccountKind } from '../../types.js';
import { defineTool, ToolError } from '../tool.js';
import { balanceWarning, display, isoDateSchema, noCoverageWarning, redactor, type CoverageWarning } from './shared.js';

/**
 * A balance older than this many days is not "recent" (settings, not money figures). Accounts used day to day have a
 * statement a month: two cycles. A mortgage, loan or investment may have one a year, or a balance the user typed in
 * once, and changes slowly: a little over a year. Leaving a mortgage out after two months kept the home in and
 * doubled the total. Every balance is shown with its date.
 */
export const STALE_BALANCE_DAYS = 62;
export const STALE_SLOW_BALANCE_DAYS = 400; // not-a-figure: days
const DAY_TO_DAY: readonly AccountKind[] = ['chequing', 'savings', 'credit_card', 'line_of_credit'];

/** The total without some balances is wrong in a known direction; a list of exclusions beside it is easily missed. */
function leftOutWarning(base: CoverageWarning | null, leftOut: readonly { account_id: string; owed: boolean; date: string | null }[]): CoverageWarning | null {
  if (leftOut.length === 0) return base;
  const names = (owed: boolean): string => leftOut.filter((l) => l.owed === owed).map((l) => `${l.account_id} (${l.date === null ? 'no balance' : `latest ${l.date}`})`).join(', ');
  const parts = [
    ...(leftOut.some((l) => l.owed) ? [`money owed on ${names(true)} is not in the total, so it is too high by that much`] : []),
    ...(leftOut.some((l) => !l.owed) ? [`${names(false)} is not in the total`] : []),
  ];
  const message = `${parts.join('; ')}; a newer statement, or balance_cents stated with upsert_account_facts, brings it back.`;
  return {
    ...(base ?? { batches: [], failed_rows: [], missing_months: [], uncovered_days: [], balance_breaks: [] }),
    codes: [...(base?.codes ?? []), 'balances_left_out'],
    message: base ? `${base.message} Also: ${message}` : message,
  };
}

export const getNetWorthTool = defineTool({
  name: 'get_net_worth',
  description:
    'Returns assets and liabilities by account from the latest balance on or before as_of (statement closing ' +
    'balances and balances stated with upsert_account_facts), plus property values on file, and the total. ' +
    'Accounts closed by as_of, with no balance, or with none recent enough (62 days before as_of for chequing, savings, cards and lines of credit; 400 for mortgages, loans, investments and other accounts), are listed in excluded_accounts and left ' +
    'out of the total; coverage_warning then says whose balance is missing and, for money owed, that the total is too high. accounts_not_on_file lists loan, mortgage and card payments, ' +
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
    const leftOut: { account_id: string; owed: boolean; date: string | null }[] = [];
    for (const acct of listAccounts(ctx.db)) {
      const base = { account_id: acct.account_id, kind: acct.kind, nickname: acct.nickname };
      const b = latestBalance(ctx.db, acct.account_id, asOf);
      if (acct.closed_date !== null && acct.closed_date <= asOf) {
        // Only the balance goes: a paid-off mortgage leaves the home, whose value is a fact on the same account.
        excluded.push({ ...base, reason: `closed on ${acct.closed_date}` });
      } else if (!b) {
        excluded.push({ ...base, reason: 'no balance on or before as_of' });
        if (OWED_KINDS.includes(acct.kind)) leftOut.push({ account_id: acct.account_id, owed: true, date: null });
      } else if (daysBetween(b.as_of_date, asOf) > (DAY_TO_DAY.includes(acct.kind) ? STALE_BALANCE_DAYS : STALE_SLOW_BALANCE_DAYS)) {
        leftOut.push({ account_id: acct.account_id, owed: b.balance_cents < 0, date: b.as_of_date });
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
      coverage_warning: leftOutWarning(assets.length + liabilities.length === 0 ? noCoverageWarning() : balanceWarning(ctx, usedBatches), leftOut),
    };
  },
});
