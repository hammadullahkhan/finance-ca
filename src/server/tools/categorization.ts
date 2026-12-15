import { z } from 'zod';
import { refreshRecurring } from '../../analysis/recurring.js';
import { compileRule, RuleError, USER_RULE_PRIORITY, userRuleId, type MatchType } from '../../categorize/engine.js';
import { cleanDescription, foldText, formerName, normalizeMerchant, squashText } from '../../categorize/merchants.js';
import { recategorizeAll, type CategoryChange } from '../../categorize/recategorize.js';
import { detectTransfers } from '../../categorize/transfers.js';
import { maskLongNumbers } from '../../ingest/mask.js';
import { dropUnusedCategory, isShippedCategory, renameCategory } from '../../store/repositories/categories.js';
import type { AppContext } from '../context.js';
import { defineTool, ToolError } from '../tool.js';
import { categoryNameInput, display, idInput, redactor, sensitiveInput, similarNames, textInput, whenSet } from './shared.js';

/** Refuses a name that would split one kind of spending in two, or carry an account number. */
function checkNewCategoryName(stored: readonly string[], name: string): void {
  // A category differing only by case or spacing would split one kind of spending across two names.
  if (name !== name.trim() || /\s{2}/.test(name)) throw new ToolError(`category name ${JSON.stringify(name)} has stray spaces`);
  // Rule 8: a category name is a key every later call repeats, so one holding an account number is refused, not
  // silently masked (the model would go on using the unmasked name).
  if (maskLongNumbers(name) !== name) {
    throw new ToolError(`category name ${JSON.stringify(maskLongNumbers(name))} holds a long number; a category name must not carry an account number (the last 4 digits at most)`);
  }
  const same = stored.find((s) => s.toLowerCase() === name.toLowerCase());
  if (same !== undefined) throw new ToolError(`category ${same} already exists; use that name (names are matched exactly)`);
}

const categoryNames = (ctx: AppContext): string[] => ctx.db.prepare(`SELECT name FROM categories ORDER BY name`).pluck().all() as string[];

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

const ruleFields = {
  match_type: z.enum(['merchant_exact', 'merchant_contains', 'description_regex', 'transaction_id']),
  pattern: textInput.describe('The merchant, text, regular expression or transaction id to match, by match_type.'),
  category: categoryNameInput,
  create_category: z.boolean().default(false),
  parent: categoryNameInput.optional().describe('Parent category when creating one. Omit for a new top-level category.'),
};

interface RuleRequest {
  match_type: MatchType;
  pattern: string;
  category: string;
  create_category: boolean;
  parent?: string | undefined;
}

/** Rules per set_category_rule call: one sorting session after a first load, kept to a reply that stays readable. */
const MAX_RULES_PER_CALL = 50;

/**
 * Checks one rule and returns it as stored (a long number masked), writing nothing. `creating` holds categories that
 * earlier rules of the same call create, so a later rule may use one without create_category.
 */
function checkRule(ctx: AppContext, input: RuleRequest, creating: ReadonlySet<string>): RuleRequest & { create: boolean } {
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
  if (ctx.db.prepare(`SELECT name FROM categories WHERE name = ?`).get(a.category) || creating.has(a.category)) return { ...a, create: false };
  if (!a.create_category) {
    // The names, so that rent goes to Mortgage/Rent rather than to a new "Rent" beside it. A parent is left out: its sub-categories say more.
    const names = ctx.db
      .prepare(`SELECT name FROM categories c WHERE name != 'Uncategorized' AND NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent = c.name) ORDER BY name`)
      .pluck()
      .all() as string[];
    throw new ToolError(`category ${a.category} does not exist; the categories are: ${names.join(', ')}. If none of them fits, pass create_category: true (and parent) to create it. Nothing was stored.`);
  }
  checkNewCategoryName([...categoryNames(ctx), ...creating], a.category);
  if (a.parent !== undefined) {
    const parent = ctx.db.prepare(`SELECT parent FROM categories WHERE name = ?`).get(a.parent) as { parent: string | null } | undefined;
    if (!parent) throw new ToolError(`parent category ${a.parent} does not exist`);
    if (parent.parent !== null) throw new ToolError(`${a.parent} is itself a sub-category; categories are two levels deep at most`);
  }
  return { ...a, create: true };
}

/** Stores a checked rule (and its new category); returns its id, the categories of the rules it replaced, and close names. */
function storeRule(ctx: AppContext, a: RuleRequest & { create: boolean }): { ruleId: string; before: string[]; similar: string[] } {
  let similar: string[] = [];
  if (a.create) {
    similar = similarNames(categoryNames(ctx), a.category);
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
  // The same shop, text or transaction filed again: the rule that said otherwise goes. Left behind, it would never
  // apply, keep a misspelt category alive, and come back if this one is removed.
  const before = ctx.db
    .prepare(`SELECT DISTINCT category FROM category_rules WHERE is_user_defined = 1 AND match_type = ? AND pattern = ? AND rule_id != ?`)
    .pluck()
    .all(a.match_type, a.pattern, ruleId) as string[];
  ctx.db.prepare(`DELETE FROM category_rules WHERE is_user_defined = 1 AND match_type = ? AND pattern = ? AND rule_id != ?`).run(a.match_type, a.pattern, ruleId);
  ctx.db
    .prepare(
      `INSERT INTO category_rules (rule_id, match_type, pattern, category, priority, is_user_defined, created_at)
       VALUES (?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT(rule_id) DO UPDATE SET created_at = excluded.created_at`,
    )
    .run(ruleId, a.match_type, a.pattern, a.category, USER_RULE_PRIORITY, ctx.clock());
  return { ruleId, before, similar };
}

/** Re-files stored transactions after rules changed: the changes (or, without apply, what would change). */
function applyRules(ctx: AppContext, apply: boolean): CategoryChange[] {
  const changes = recategorizeAll(ctx.db, { dryRun: !apply });
  if (apply) {
    detectTransfers(ctx.db);
    refreshRecurring(ctx.db, ctx.clock);
  }
  return changes;
}

export const setCategoryRuleTool = defineTool({
  name: 'set_category_rule',
  writes: true,
  description:
    'Adds a categorization rule, which wins over the built-in ones; one with the same match_type and pattern replaces the ' +
    'earlier. match_type: merchant_exact, merchant_contains, description_regex (on the raw bank description, ' +
    'case-insensitive, no lookaround or backreferences), or transaction_id (one transaction, by its id from ' +
    'query_transactions, such as an e-transfer that was rent), which wins over all others. The category must exist unless ' +
    'create_category is true. With apply_to_existing (default), stored transactions are re-categorized and a preview ' +
    'returned. A transfer category (Transfers, Credit Card Payment, Investments) takes the rows out of spending totals; any ' +
    `other puts them back. rules takes up to ${String(MAX_RULES_PER_CALL)} at once (such as get_uncategorized's merchants), ` +
    'all stored or, if one is refused, none.',
  inputSchema: {
    match_type: ruleFields.match_type.optional(),
    pattern: ruleFields.pattern.optional(),
    category: ruleFields.category.optional(),
    create_category: ruleFields.create_category,
    parent: ruleFields.parent,
    rules: z
      // Each item's fields are described once, at the top level, to keep the tool list (sent in every chat) small.
      .array(z.object({ ...ruleFields, pattern: textInput, parent: categoryNameInput.optional() }).strict())
      .min(1)
      .max(MAX_RULES_PER_CALL)
      .optional()
      .describe('Instead of the fields above: several rules, each with those fields.'),
    apply_to_existing: z.boolean().default(true),
    ...sensitiveInput,
  },
  handler: (ctx, input) => {
    const single = input.match_type !== undefined || input.pattern !== undefined || input.category !== undefined;
    if (input.rules !== undefined) {
      if (single || input.parent !== undefined || input.create_category) {
        throw new ToolError('pass rules, or match_type, pattern and category for one rule, not both (create_category and parent go inside each rule)');
      }
      return setRules(ctx, input.rules, input.apply_to_existing, input.include_sensitive_detail);
    }
    if (input.match_type === undefined || input.pattern === undefined || input.category === undefined) {
      throw new ToolError('pass match_type, pattern and category (one rule), or rules (several)');
    }
    const req: RuleRequest = { match_type: input.match_type, pattern: input.pattern, category: input.category, create_category: input.create_category, parent: input.parent };
    const a = checkRule(ctx, req, new Set());
    const { ruleId, before, similar } = storeRule(ctx, a);
    const changes = applyRules(ctx, input.apply_to_existing);
    const dropped = before.flatMap((c) => dropUnusedCategory(ctx.db, c, ctx.config.settings.sensitive_categories));
    return {
      rule_id: ruleId,
      ...whenSet({ replaced_rule_for: before, unused_categories_removed: dropped }),
      applied: input.apply_to_existing,
      transactions_affected: input.apply_to_existing ? changes.length : 0,
      transactions_that_would_change: changes.length,
      // A new category with a name close to an existing one is allowed (Pet vs Pets may both be meant), but named.
      ...(similar.length > 0 ? { similar_existing_categories: similar } : {}),
      ...(changes.length === 0 && a.match_type !== 'transaction_id' ? unmatched(ctx, a.match_type, a.pattern, input.include_sensitive_detail) : {}),
      preview: previewOf(ctx, changes, input.include_sensitive_detail, 10),
    };
  },
});

/** Several rules: every one checked before any is stored, then stored together and applied once. */
function setRules(ctx: AppContext, rules: readonly RuleRequest[], apply: boolean, includeSensitive: boolean): Record<string, unknown> {
  const seen = new Map<string, number>();
  const creating = new Set<string>();
  const checked = rules.map((r, i) => {
    let c: RuleRequest & { create: boolean };
    try {
      c = checkRule(ctx, r, creating);
    } catch (err) {
      if (err instanceof ToolError) {
        const why = err.message.includes('Nothing was stored.') ? err.message : `${err.message.replace(/\.?$/, '.')} Nothing was stored.`;
        throw new ToolError(`rules[${String(i)}] (${r.match_type} ${JSON.stringify(maskLongNumbers(r.pattern))}): ${why}`);
      }
      throw err;
    }
    const key = `${c.match_type}\n${c.pattern}`;
    const earlier = seen.get(key);
    if (earlier !== undefined) throw new ToolError(`rules[${String(earlier)}] and rules[${String(i)}] have the same match_type and pattern; keep one. Nothing was stored.`);
    seen.set(key, i);
    if (c.create) creating.add(c.category);
    return c;
  });
  const { stored, changes, dropped } = ctx.db.transaction(() => {
    const stored = checked.map((c) => ({ c, ...storeRule(ctx, c) }));
    const changes = applyRules(ctx, apply);
    const dropped = [...new Set(stored.flatMap((s) => s.before))].flatMap((cat) => dropUnusedCategory(ctx.db, cat, ctx.config.settings.sensitive_categories));
    return { stored, changes, dropped };
  })();
  const filedBy = ctx.db.prepare(`SELECT COUNT(*) FROM transactions WHERE category_source = 'rule:' || ?`).pluck();
  return {
    rules: stored.map(({ c, ruleId, before, similar }) => {
      const matched = apply ? (filedBy.get(ruleId) as number) : null;
      return {
        rule_id: ruleId,
        match_type: c.match_type,
        pattern: c.pattern,
        category: c.category,
        ...whenSet({ replaced_rule_for: before }),
        ...(apply ? { transactions_filed: matched } : {}),
        ...(similar.length > 0 ? { similar_existing_categories: similar } : {}),
        ...(matched === 0 && c.match_type !== 'transaction_id' ? unmatched(ctx, c.match_type, c.pattern, includeSensitive) : {}),
      };
    }),
    ...whenSet({ unused_categories_removed: dropped }),
    applied: apply,
    transactions_affected: apply ? changes.length : 0,
    transactions_that_would_change: changes.length,
    preview: previewOf(ctx, changes, includeSensitive, 10),
  };
}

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
    'Removes a rule added with set_category_rule (rule_id from list_categories with include_rules) and re-categorizes ' +
    'without it. A category the user made that nothing uses any more goes too. Built-in rules cannot be removed; a user ' +
    'rule overrides them.',
  inputSchema: {
    rule_id: idInput,
    apply_to_existing: z.boolean().default(true),
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    const rule = ctx.db.prepare(`SELECT is_user_defined, category FROM category_rules WHERE rule_id = ?`).get(a.rule_id) as { is_user_defined: number; category: string } | undefined;
    if (!rule) throw new ToolError(`no rule ${a.rule_id}; list_categories with include_rules lists the rules you added`);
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
      ...whenSet({ unused_categories_removed: dropUnusedCategory(ctx.db, rule.category, ctx.config.settings.sensitive_categories) }),
      applied: a.apply_to_existing,
      transactions_affected: a.apply_to_existing ? changes.length : 0,
      transactions_that_would_change: changes.length,
      preview: previewOf(ctx, changes, a.include_sensitive_detail, 10),
    };
  },
});

/** Rolls back a dry run: the rename is tried, counted and taken back. */
class Undo extends Error {}

function checkRename(ctx: AppContext, { from, to }: { from: string; to: string }): void {
  const stored = categoryNames(ctx);
  if (!stored.includes(from)) throw new ToolError(`category ${from} does not exist; list_categories shows the names`);
  if (isShippedCategory(from)) throw new ToolError(`${from} is a built-in category and keeps its name; set_category_rule files a merchant under another one`);
  if (from === to) throw new ToolError('from and to are the same name');
  if (ctx.config.settings.sensitive_categories.some((s) => s.toLowerCase() === from.toLowerCase())) {
    throw new ToolError(`${from} is named in sensitive_categories in config/settings.json, which must name an existing category: change it there first`);
  }
  if (!stored.includes(to)) checkNewCategoryName(stored.filter((s) => s !== from), to);
  else {
    const target = ctx.db.prepare(`SELECT parent FROM categories WHERE name = ?`).get(to) as { parent: string | null };
    const children = ctx.db.prepare(`SELECT COUNT(*) FROM categories WHERE parent = ?`).pluck().get(from) as number;
    if (children > 0 && target.parent !== null) throw new ToolError(`${from} has sub-categories and ${to} is itself one; categories are two levels deep at most`);
  }
}

export const recategorizeTool = defineTool({
  name: 'recategorize',
  writes: true,
  description:
    'Re-runs every categorization rule over all stored transactions. dry_run (default true) returns the changes ' +
    'without writing them; dry_run false applies them and re-runs transfer pairing. rename_category first renames a category ' +
    'you made, or merges it into the one that has the new name: its transactions, rules and sub-categories move with it.',
  inputSchema: {
    dry_run: z.boolean().default(true),
    rename_category: z.object({ from: categoryNameInput, to: categoryNameInput }).strict().optional().describe('A category added with create_category; a built-in one keeps its name.'),
    ...sensitiveInput,
  },
  handler: (ctx, a) => {
    if (a.rename_category) checkRename(ctx, a.rename_category);
    let renamed: Record<string, unknown> | null = null;
    let changes: CategoryChange[] = [];
    let preview: unknown[] = [];
    const run = ctx.db.transaction(() => {
      if (a.rename_category) {
        const { from, to } = a.rename_category;
        const merged = categoryNames(ctx).includes(to);
        renamed = { from, to, merged_into_existing: merged, ...renameCategory(ctx.db, from, to) };
      }
      changes = recategorizeAll(ctx.db, { dryRun: a.dry_run });
      // Built here: after a dry run is taken back, a new name is unknown, and whether it is sensitive with it.
      preview = previewOf(ctx, changes, a.include_sensitive_detail, 100);
      if (a.dry_run) throw new Undo();
    });
    try {
      run.immediate();
    } catch (err) {
      if (!(err instanceof Undo)) throw err;
    }
    const paired = a.dry_run ? null : detectTransfers(ctx.db);
    if (!a.dry_run) refreshRecurring(ctx.db, ctx.clock);
    return {
      dry_run: a.dry_run,
      ...whenSet({ renamed_category: renamed }),
      changed_count: changes.length,
      changes: preview,
      changes_truncated: changes.length > 100,
      transfers: paired,
    };
  },
});

export const getUncategorizedTool = defineTool({
  name: 'get_uncategorized',
  description:
    'Returns transactions with no category, grouped by merchant, largest groups first, with counts, totals, dates and up to ' +
    'three sample bank descriptions each: enough to write rules in bulk with set_category_rule.',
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
