import { z } from 'zod';
import { CARD_CREDIT_SQL, inflowClassifier, REFUND_KINDS } from '../../analysis/inflow.js';
import { findAnomalies } from '../../analysis/anomalies.js';
import { movementsOffFile, type OffFileMovement } from '../../analysis/accounts-not-on-file.js';
import { findBalanceBreaks } from '../../analysis/balance-breaks.js';
import { findCoverageGaps, periodLabel, statementHoles } from '../../analysis/coverage.js';
import { cadencesOutsideWindow, dataEndByAccount, detectRecurring, loadRecurringCandidates } from '../../analysis/recurring.js';
import { addMonths, localDate } from '../../ingest/dates.js';
import { roundRatio } from '../../money.js';
import { getAccount } from '../../store/repositories/accounts.js';
import type { AppContext } from '../context.js';
import { defineTool, ToolError } from '../tool.js';
import { addRange, balanceWarning, idInput, idListInput, coverageWarning, display, excludedTransfers, rangeInput, redactor, sensitiveInput, whenSet, Where, noCoverageWarning } from './shared.js';

const includeTransfersInput = {
  include_transfers: z.boolean().default(false).describe('Count transfers between your own accounts (card payments, savings moves). Off by default.'),
};

export const getRecurringChargesTool = defineTool({
  name: 'get_recurring_charges',
  description:
    'Returns recurring charges (subscriptions, bills) detected from same-merchant, regular-interval money-out ' +
    'transactions of similar amounts, or of varying amounts when the dates alone are regular (amount_varies, as for electricity): cadence (weekly/biweekly/semi_monthly/monthly/bimonthly/quarterly/semi_annual/annual), occurrences, typical amount (from the ' +
    'latest price; the median when it varies), amount_changes over time, first/last seen, annualized cost (typical, or the average when it varies, × occurrences per year; null once the charge appears to have ended), and ' +
    'appears_active — false when the next charge is more than 1.5 cadences overdue relative to the last date the ' +
    'account has data for; later_charges then counts charges the same merchant made since, outside the pattern (an instalment bill at a new price), so it has not stopped charging. amount_changes, later_charges and redacted are left out when there is nothing to say. The lookback window ends at the latest transaction on file, not today. cadences_outside_window ' +
    'lists the intervals it is too short to show: a yearly charge needs lookback_months above 24, or above 12 with min_occurrences 2.',
  inputSchema: {
    lookback_months: z.number().int().min(1).max(120).default(12),
    min_occurrences: z.number().int().min(2).max(100).default(3),
    ...includeTransfersInput,
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    const candidates = loadRecurringCandidates(ctx.db, { lookbackMonths: a.lookback_months, includeTransfers: a.include_transfers });
    const dataEnd = dataEndByAccount(ctx.db);
    const series = detectRecurring(candidates, { minOccurrences: a.min_occurrences, dataEnd, holes: statementHoles(ctx.db) });
    const redact = redactor(ctx, a.include_sensitive_detail);
    const latest = [...dataEnd.values()].sort().pop() ?? null;
    const from = latest === null ? undefined : addMonths(latest, -a.lookback_months);
    return {
      window: { from: from ?? null, to: latest },
      cadences_outside_window: cadencesOutsideWindow(a.lookback_months, a.min_occurrences),
      recurring: series.map((s) => {
        const r = redact(s.category);
        return {
          merchant: r.hideText ? null : s.merchant,
          category: r.category,
          account_ids: s.account_ids,
          cadence: s.cadence,
          occurrences: s.occurrences,
          typical_amount_cents: s.typical_amount_cents,
          typical_amount_display: display(s.typical_amount_cents),
          amount_varies: s.amount_varies,
          first_seen: s.first_seen,
          last_seen: s.last_seen,
          appears_active: s.appears_active,
          days_since_last_seen: s.days_since_last_seen,
          annualized_cost_cents: s.appears_active ? s.annualized_cost_cents : null,
          annualized_cost_display: s.appears_active ? display(s.annualized_cost_cents) : null,
          ...whenSet({ amount_changes: s.amount_changes, later_charges: s.later_charges, redacted: r.redacted }),
        };
      }),
      coverage_warning: latest === null ? noCoverageWarning() : coverageWarning(ctx, from, latest),
    };
  },
});

export const getCashFlowTool = defineTool({
  name: 'get_cash_flow',
  description:
    'Returns money in, refunds, money out and net per period (month, quarter or year), plus savings_rate = net / inflow as a ' +
    'ratio (null when there was no inflow). refunds_cents is money in that gives back money spent (store and tax refunds, ' +
    'card rewards): part of net, not of inflow. inflow_without_category_cents is the part of the total inflow with no category, ' +
    'which may be income or someone paying you back. Transfers between your own accounts are excluded by default, so paying ' +
    'the card from chequing is neither inflow nor outflow; transfers_excluded gives their total, and in ' +
    'other_side_not_stored the part with no matching row in another stored account.',
  inputSchema: {
    ...rangeInput,
    granularity: z.enum(['month', 'quarter', 'year']).default('month'),
    account_ids: idListInput.optional().describe('Omit for all accounts.'),
    ...includeTransfersInput,
  },
  handler: (ctx, a) => {
    const w = new Where();
    addRange(w, a.from, a.to);
    w.in('t.account_id', a.account_ids);
    const excluded = a.include_transfers ? null : excludedTransfers(ctx, w);
    if (!a.include_transfers) w.add('t.is_transfer = 0');
    const rows = ctx.db
      .prepare(
        `SELECT t.txn_date AS d, t.category, t.is_transfer, ${CARD_CREDIT_SQL} AS card_credit,
                SUM(CASE WHEN t.amount_cents > 0 THEN t.amount_cents ELSE 0 END) AS inflow,
                SUM(CASE WHEN t.amount_cents < 0 THEN t.amount_cents ELSE 0 END) AS outflow,
                COUNT(*) AS n
         FROM transactions t ${w.toSql()} GROUP BY t.txn_date, t.category, t.is_transfer, card_credit ORDER BY t.txn_date`,
      )
      .all(...w.params) as { d: string; category: string | null; is_transfer: number; card_credit: number; inflow: number; outflow: number; n: number }[];
    const kindOf = inflowClassifier(ctx.db);
    let unfiled = 0;
    const periods = new Map<string, { inflow: number; refunds: number; outflow: number; n: number }>();
    for (const r of rows) {
      const k = periodLabel(r.d, a.granularity);
      const p = periods.get(k) ?? { inflow: 0, refunds: 0, outflow: 0, n: 0 };
      const kind = kindOf(r.category, r.card_credit);
      if (r.is_transfer === 0 && REFUND_KINDS.has(kind)) p.refunds += r.inflow;
      else p.inflow += r.inflow;
      if (r.is_transfer === 0 && kind === 'uncategorized') unfiled += r.inflow;
      p.outflow += r.outflow;
      p.n += r.n;
      periods.set(k, p);
    }
    const shape = (inflow: number, refunds: number, outflow: number): Record<string, unknown> => ({
      inflow_cents: inflow,
      refunds_cents: refunds,
      outflow_cents: outflow,
      net_cents: inflow + refunds + outflow,
      inflow_display: display(inflow),
      refunds_display: display(refunds),
      outflow_display: display(outflow),
      net_display: display(inflow + refunds + outflow),
      savings_rate: inflow > 0 ? roundRatio((inflow + refunds + outflow) / inflow, 4) : null,
    });
    let tin = 0;
    let tref = 0;
    let tout = 0;
    const out = [...periods.entries()].map(([period, p]) => {
      tin += p.inflow;
      tref += p.refunds;
      tout += p.outflow;
      return { period, ...shape(p.inflow, p.refunds, p.outflow), txn_count: p.n };
    });
    return {
      granularity: a.granularity,
      periods: out,
      total: shape(tin, tref, tout),
      inflow_without_category_cents: unfiled,
      transfers_excluded: excluded,
      coverage_warning: coverageWarning(ctx, a.from, a.to, a.account_ids),
    };
  },
});

const offFile = (ctx: AppContext, to: string | undefined): OffFileMovement[] => {
  const redact = redactor(ctx, false);
  return movementsOffFile(ctx.db, to ?? localDate(ctx.clock()), (c) => redact(c).hideText);
};

export const getCoverageGapsTool = defineTool({
  name: 'get_coverage_gaps',
  description:
    'Returns, per account, the months with no ingested statement, and uncovered_days: stretches of more than a week with none, ' +
    'in months a statement does touch (a card cycle that ends mid-month). Without from/to, only gaps between an account’s ' +
    'first and last statement count; with them, months in that range outside the ingested statements are reported too. ' +
    'A total over a range with missing months covers less than the range. balance_breaks lists consecutive statements ' +
    'of one account whose balances do not chain (the later opening balance differs from the earlier closing balance): ' +
    'transactions between them are missing, or one file is another account. accounts_not_on_file lists card payments, ' +
    'transfers, investments, loan and mortgage payments of the last 12 months whose other side is not stored: that ' +
    'account’s purchases and balance are in no total.',
  inputSchema: {
    ...rangeInput,
    account_ids: idListInput.optional(),
  },
  handler: (ctx, a) => ({
    accounts_not_on_file: offFile(ctx, a.to),
    gaps: findCoverageGaps(ctx.db, { today: localDate(ctx.clock()), from: a.from, to: a.to, accountIds: a.account_ids }),
    balance_breaks: findBalanceBreaks(ctx.db, { from: a.from, to: a.to, accountIds: a.account_ids }),
  }),
});

export const getBalanceHistoryTool = defineTool({
  name: 'get_balance_history',
  description:
    'Returns the balance of one account over time, oldest first: statement closing balances (source "statement"), ' +
    'month ends inside a reconciled statement derived from its closing balance ("statement_month_end"), and balances ' +
    'you stated ("user_stated"). Card and loan balances owed are negative.',
  inputSchema: {
    account_id: idInput,
    ...rangeInput,
  },
  handler: (ctx, a) => {
    if (!getAccount(ctx.db, a.account_id)) throw new ToolError(`unknown account ${a.account_id}; list_accounts shows the ids`);
    const rows = ctx.db
      .prepare(
        `SELECT as_of_date, balance_cents, source, batch_id FROM balances
         WHERE account_id = ? AND (? IS NULL OR as_of_date >= ?) AND (? IS NULL OR as_of_date <= ?)
         ORDER BY as_of_date, CASE source WHEN 'statement' THEN 0 WHEN 'statement_month_end' THEN 1 ELSE 2 END`,
      )
      .all(a.account_id, a.from ?? null, a.from ?? null, a.to ?? null, a.to ?? null) as { as_of_date: string; balance_cents: number; source: string; batch_id: string | null }[];
    return {
      account_id: a.account_id,
      balances: rows.map((r) => ({ date: r.as_of_date, balance_cents: r.balance_cents, balance_display: display(r.balance_cents), source: r.source })),
      coverage_warning: balanceWarning(ctx, rows.map((r) => r.batch_id)),
    };
  },
});

export const findAnomaliesTool = defineTool({
  name: 'find_anomalies',
  description:
    'Returns money-out transactions in the range that are statistically unusual against your own history, each with ' +
    'the statistic that tripped: amount_outlier_for_category (robust z-score of the amount within its category, with ' +
    'the category median), new_merchant_large_amount (first charge at a merchant above a high percentile of past ' +
    'charges), possible_duplicate_charge (same account, merchant and amount within a day), recurring_amount_jump (a ' +
    'recurring charge whose price rose). sensitivity high flags more, low flags fewer. Purely statistical: a flag is ' +
    'not a finding of error. z_score, category_median_cents and redacted appear only where they apply. At most `limit` are returned, newest first; `truncated: true` means more were flagged ' +
    '(`total_flagged`): narrow the range rather than treat the list as complete.',
  inputSchema: {
    from: rangeInput.from.unwrap().describe('First date, inclusive (YYYY-MM-DD).'),
    to: rangeInput.to.unwrap().describe('Last date, inclusive (YYYY-MM-DD).'),
    sensitivity: z.enum(['low', 'medium', 'high']).default('medium'),
    limit: z.number().int().min(1).max(500).default(100), // not-a-figure: flags per call
    ...includeTransfersInput,
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    if (a.from > a.to) throw new ToolError('from is after to');
    const redact = redactor(ctx, a.include_sensitive_detail);
    const all = findAnomalies(ctx.db, { from: a.from, to: a.to, sensitivity: a.sensitivity, includeTransfers: a.include_transfers });
    // Newest first, so a cut keeps the recent flags.
    const found = [...all].sort((x, y) => (x.txn.txn_date < y.txn.txn_date ? 1 : x.txn.txn_date > y.txn.txn_date ? -1 : x.txn.id < y.txn.id ? -1 : 1)).slice(0, a.limit);
    return {
      sensitivity: a.sensitivity,
      total_flagged: all.length,
      returned: found.length,
      truncated: all.length > found.length,
      anomalies: found.map((f) => {
        const r = redact(f.txn.category);
        return {
          id: f.txn.id,
          account_id: f.txn.account_id,
          date: f.txn.txn_date,
          amount_cents: f.txn.amount_cents,
          amount_display: display(f.txn.amount_cents),
          merchant: r.hideText ? null : f.txn.merchant,
          raw_description: r.hideText ? null : f.txn.raw_description,
          category: r.category,
          reason: f.reason,
          // Duplicate ids and recurring prices carry no merchant text, so they stay.
          detail: f.detail,
          ...whenSet({ z_score: f.z_score, category_median_cents: f.category_median_cents, redacted: r.redacted }),
        };
      }),
      coverage_warning: coverageWarning(ctx, a.from, a.to),
    };
  },
});
