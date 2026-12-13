import { z } from 'zod';
import { refreshRecurring } from '../../analysis/recurring.js';
import { compileRule, RuleError, USER_RULE_PRIORITY, userRuleId, type MatchType } from '../../categorize/engine.js';
import { cleanDescription, foldText, formerName, normalizeMerchant, squashText } from '../../categorize/merchants.js';
import { recategorizeAll, type CategoryChange } from '../../categorize/recategorize.js';
import { detectTransfers } from '../../categorize/transfers.js';
import { maskLongNumbers } from '../../ingest/mask.js';
import type { AppContext } from '../context.js';
import { defineTool, ToolError } from '../tool.js';
import { categoryNameInput, display, idInput, redactor, sensitiveInput, similarNames, textInput } from './shared.js';

/** Change preview with sensitive rows redacted (doc 02 Conventions). */
function previewOf(ctx: AppContext, changes: readonly CategoryChange[], includeSensitive: boolean, limit: number): unknown[] {
  const cats = ctx.db.prepare(`SELECT name, parent, is_sensitive FROM categories`).all() as { name: string; parent: string | null; is_sensitive: number }[];
  const info = new Map(cats.map((c) => [c.name, c]));
  const isSensitive = (n: string | null): boolean => n !== null && info.get(n)?.is_sensitive === 1;
  const shown = (n: string | null, hide: boolean): string | null => (hide && isSensitive(n) ? (info.get(n ?? '')?.parent ?? n) : n);
  const redactAll = ctx.config.settings.redact_merchants && !includeSensitive;
  return changes.slice(0, limit).map((c) => {
    const hide = !includeSensitive && (isSensitive(c.from.category) || isSensitive(c.to.category));
    return {
      id: c.id,
      date: c.date,
      amount_cents: c.amount_cents,
      amount_display: display(c.amount_cents),
      raw_description: hide || redactAll ? null : c.raw_description,
      from_category: shown(c.from.category, hide),
      to_category: shown(c.to.category, hide),
      from_is_transfer: c.from.is_transfer,
      to_is_transfer: c.to.is_transfer,
      redacted: hide || redactAll,
    };
  });
}

export const setCategoryRuleTool = defineTool({
  name: 'set_category_rule',
  writes: true,
  description:
    'Adds a categorization rule. User rules take precedence over the built-in defaults. match_type: merchant_exact ' +
    '(equals the normalized merchant), merchant_contains (substring of the merchant), or description_regex (regular ' +
    'expression on the raw bank description, case-insensitive; no backreferences or lookaround, since patterns run in ' +
    'linear time), or transaction_id (one transaction, by its id from query_transactions: an unusual purchase at a ' +
    'shop, or one e-transfer that was rent), which wins over every other rule. The category must exist unless create_category is ' +
    'true. With apply_to_existing (default), every stored transaction is re-categorized and the number changed is ' +
    'returned with a preview. Assigning a transfer category (Transfers, Credit Card Payment, Investments) also marks ' +
    'the transactions as transfers, which removes them from spending totals; any other category puts them back.',
  inputSchema: {
    match_type: z.enum(['merchant_exact', 'merchant_contains', 'description_regex', 'transaction_id']),
    pattern: textInput.describe('The merchant, text, regular expression or transaction id to match, by match_type.'),
    category: categoryNameInput,
    create_category: z.boolean().default(false),
    parent: categoryNameInput.optional().describe('Parent category when creating one. Omit for a new top-level category.'),
    apply_to_existing: z.boolean().default(true),
    ...sensitiveInput,
  },
  handler: (ctx, input) => {
    // Rule 8: stored descriptions keep only the last 4 digits of a long number, so a pattern is masked the same way:
    // nothing holds the full number, and "TFR-TO 123456789012" matches the stored "TFR-TO …9012".
    // A transaction id is a hash, which can hold a run of digits; it is checked against the stored ids instead.
    const oneTransaction = input.match_type === 'transaction_id';
    if (oneTransaction && !ctx.db.prepare(`SELECT 1 FROM transactions WHERE id = ?`).get(input.pattern)) {
      throw new ToolError(`no transaction ${JSON.stringify(maskLongNumbers(input.pattern))}; query_transactions returns the id of each`);
    }
    const a = oneTransaction ? input : { ...input, pattern: maskLongNumbers(input.pattern) };
    try {
      compileRule({ rule_id: 'check', match_type: a.match_type, pattern: a.pattern, category: a.category, priority: 0 });
    } catch (err) {
      if (err instanceof RuleError) throw new ToolError(err.message);
      throw err;
    }
    const exists = ctx.db.prepare(`SELECT name FROM categories WHERE name = ?`).get(a.category);
    let similar: string[] = [];
    if (!exists) {
      if (!a.create_category) {
        // The names, so that rent goes to Mortgage/Rent rather than to a new "Rent" beside it. A parent is left out: its sub-categories say more.
        const names = ctx.db
          .prepare(`SELECT name FROM categories c WHERE name != 'Uncategorized' AND NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent = c.name) ORDER BY name`)
          .pluck()
          .all() as string[];
        throw new ToolError(`category ${a.category} does not exist; the categories are: ${names.join(', ')}. If none of them fits, pass create_category: true (and parent) to create it. Nothing was stored.`);
      }
      // A category differing only by case or spacing would split one kind of spending across two names.
      if (a.category !== a.category.trim() || /\s{2}/.test(a.category)) throw new ToolError(`category name ${JSON.stringify(a.category)} has stray spaces`);
      // Rule 8: a category name is a key every later call repeats, so one holding an account number is refused, not
      // silently masked (the model would go on using the unmasked name).
      if (maskLongNumbers(a.category) !== a.category) {
        throw new ToolError(`category name ${JSON.stringify(maskLongNumbers(a.category))} holds a long number; a category name must not carry an account number (the last 4 digits at most)`);
      }
      const stored = ctx.db.prepare(`SELECT name FROM categories ORDER BY name`).pluck().all() as string[];
      const same = stored.find((s) => s.toLowerCase() === a.category.toLowerCase());
      if (same !== undefined) throw new ToolError(`category ${same} already exists; use that name (names are matched exactly)`);
      similar = similarNames(stored, a.category);
      if (a.parent !== undefined) {
        const parent = ctx.db.prepare(`SELECT parent FROM categories WHERE name = ?`).get(a.parent) as { parent: string | null } | undefined;
        if (!parent) throw new ToolError(`parent category ${a.parent} does not exist`);
        if (parent.parent !== null) throw new ToolError(`${a.parent} is itself a sub-category; categories are two levels deep at most`);
      }
      // A new category inherits its parent's sensitive and transfer flags.
      ctx.db
        .prepare(
          `INSERT INTO categories (name, parent, is_discretionary, is_transfer, is_sensitive, created_at)
           SELECT ?, ?, 1, COALESCE((SELECT is_transfer FROM categories WHERE name = ?), 0),
                  COALESCE((SELECT is_sensitive FROM categories WHERE name = ?), 0), ?`,
        )
        .run(a.category, a.parent ?? null, a.parent ?? '', a.parent ?? '', ctx.clock());
    }

    const ruleId = userRuleId(a.match_type, a.pattern, a.category);
    // One transaction has one category: a new one replaces the rule that set the last.
    if (oneTransaction) ctx.db.prepare(`DELETE FROM category_rules WHERE match_type = 'transaction_id' AND pattern = ? AND rule_id != ?`).run(a.pattern, ruleId);
    ctx.db
      .prepare(
        `INSERT INTO category_rules (rule_id, match_type, pattern, category, priority, is_user_defined, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(rule_id) DO UPDATE SET created_at = excluded.created_at`,
      )
      .run(ruleId, a.match_type, a.pattern, a.category, USER_RULE_PRIORITY, ctx.clock());

    const changes = recategorizeAll(ctx.db, { dryRun: !a.apply_to_existing });
    if (a.apply_to_existing) {
      detectTransfers(ctx.db);
      refreshRecurring(ctx.db, ctx.clock);
    }
    return {
      rule_id: ruleId,
      applied: a.apply_to_existing,
      transactions_affected: a.apply_to_existing ? changes.length : 0,
      transactions_that_would_change: changes.length,
      // A new category with a name close to an existing one is allowed (Pet vs Pets may both be meant), but named.
      ...(similar.length > 0 ? { similar_existing_categories: similar } : {}),
      ...(changes.length === 0 && !oneTransaction ? unmatched(ctx, a.match_type, a.pattern, a.include_sensitive_detail) : {}),
      preview: previewOf(ctx, changes, a.include_sensitive_detail, 10),
    };
  },
});

/**
 * Why a rule changed nothing: a name typed differently from the bank's ("fakeshop" for "Fake Shop") is stored and
 * then never applies, with nothing to show it. Only rows whose text may be shown are looked at (doc 06 §3.1).
 */
function unmatched(ctx: AppContext, matchType: MatchType, pattern: string, includeSensitive: boolean): Record<string, unknown> {
  const redact = redactor(ctx, includeSensitive);
  if (redact.redactAll) return {};
  const rows = (ctx.db.prepare(`SELECT DISTINCT merchant, raw_description, category FROM transactions`).all() as { merchant: string | null; raw_description: string; category: string | null }[]).filter(
    (r) => !redact(r.category).hideText,
  );
  const rule = compileRule({ rule_id: 'check', match_type: matchType, pattern, category: '', priority: 0 });
  if (rows.some((r) => rule.test(r.merchant, r.raw_description, foldText(r.merchant ?? r.raw_description), formerName(r.raw_description)))) return {};
  const squashed = squashText(pattern);
  const near = matchType === 'description_regex' || squashed === '' ? [] : rows.filter((r) => [r.merchant ?? '', r.raw_description].some((t) => squashText(t).includes(squashed)));
  return {
    note: 'No stored transaction matches this rule (hidden health purchases were not looked at). It is kept for later statements; remove_category_rule removes it.',
    similar_merchants: [...new Set(near.map((r) => r.merchant ?? r.raw_description))].sort().slice(0, 5),
  };
}

export const removeCategoryRuleTool = defineTool({
  name: 'remove_category_rule',
  writes: true,
  description:
    'Removes a rule added with set_category_rule (list_categories lists them with their rule_id). With ' +
    'apply_to_existing (default), every stored transaction is re-categorized without it and the number changed is ' +
    'returned with a preview. Built-in default rules cannot be removed; a user rule overrides them.',
  inputSchema: {
    rule_id: idInput,
    apply_to_existing: z.boolean().default(true),
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    const rule = ctx.db.prepare(`SELECT is_user_defined FROM category_rules WHERE rule_id = ?`).get(a.rule_id) as { is_user_defined: number } | undefined;
    if (!rule) throw new ToolError(`no rule ${a.rule_id}; list_categories lists the rules you added`);
    if (rule.is_user_defined !== 1) throw new ToolError(`${a.rule_id} is a built-in default rule and cannot be removed; add a rule with set_category_rule to override it`);
    const changes = ctx.db.transaction(() => {
      ctx.db.prepare(`DELETE FROM category_rules WHERE rule_id = ?`).run(a.rule_id);
      return recategorizeAll(ctx.db, { dryRun: !a.apply_to_existing });
    })();
    if (a.apply_to_existing) {
      detectTransfers(ctx.db);
      refreshRecurring(ctx.db, ctx.clock);
    }
    return {
      rule_id: a.rule_id,
      removed: true,
      applied: a.apply_to_existing,
      transactions_affected: a.apply_to_existing ? changes.length : 0,
      transactions_that_would_change: changes.length,
      preview: previewOf(ctx, changes, a.include_sensitive_detail, 10),
    };
  },
});

export const recategorizeTool = defineTool({
  name: 'recategorize',
  writes: true,
  description:
    'Re-runs every categorization rule over all stored transactions. dry_run (default true) returns the changes ' +
    'without writing them; dry_run false applies them and re-runs transfer pairing.',
  inputSchema: {
    dry_run: z.boolean().default(true),
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    const changes = recategorizeAll(ctx.db, { dryRun: a.dry_run });
    const paired = a.dry_run ? null : detectTransfers(ctx.db);
    if (!a.dry_run) refreshRecurring(ctx.db, ctx.clock);
    return {
      dry_run: a.dry_run,
      changed_count: changes.length,
      changes: previewOf(ctx, changes, a.include_sensitive_detail, 100),
      changes_truncated: changes.length > 100,
      transfers: paired,
    };
  },
});

export const getUncategorizedTool = defineTool({
  name: 'get_uncategorized',
  description:
    'Returns transactions with no category, grouped by normalized merchant (largest groups first) with counts, ' +
    'totals, date range and up to three sample bank descriptions per group — enough to propose rules in bulk with ' +
    'set_category_rule. With the redact_merchants setting on, merchant and samples are withheld (redacted: true).',
  inputSchema: {
    limit: z.number().int().min(1).max(500).default(50).describe('Maximum number of merchant groups.'),
  },
  handler: (ctx, a) => {
    const rows = ctx.db
      .prepare(`SELECT raw_description, merchant, amount_cents, txn_date FROM transactions WHERE category IS NULL ORDER BY txn_date, raw_description, amount_cents`)
      .all() as { raw_description: string; merchant: string | null; amount_cents: number; txn_date: string }[];
    const groups = new Map<string, { merchant: string; txn_count: number; total_cents: number; first_date: string; last_date: string; samples: Set<string> }>();
    for (const r of rows) {
      const key = r.merchant ?? normalizeMerchant(r.raw_description) ?? cleanDescription(r.raw_description);
      const g = groups.get(key) ?? { merchant: key, txn_count: 0, total_cents: 0, first_date: r.txn_date, last_date: r.txn_date, samples: new Set<string>() };
      g.txn_count++;
      g.total_cents += r.amount_cents;
      g.last_date = r.txn_date;
      if (g.samples.size < 3) g.samples.add(r.raw_description);
      groups.set(key, g);
    }
    const hide = ctx.config.settings.redact_merchants;
    // Ties fall back to the merchant name, never to the order rows were ingested in.
    const sorted = [...groups.values()].sort(
      (x, y) => y.txn_count - x.txn_count || Math.abs(y.total_cents) - Math.abs(x.total_cents) || (x.merchant < y.merchant ? -1 : x.merchant > y.merchant ? 1 : 0),
    );
    return {
      uncategorized_transactions: rows.length,
      groups: sorted.slice(0, a.limit).map((g) => ({
        merchant: hide ? null : g.merchant,
        txn_count: g.txn_count,
        total_cents: g.total_cents,
        total_display: display(g.total_cents),
        first_date: g.first_date,
        last_date: g.last_date,
        sample_descriptions: hide ? [] : [...g.samples],
        redacted: hide,
      })),
      groups_truncated: sorted.length > a.limit,
    };
  },
});
