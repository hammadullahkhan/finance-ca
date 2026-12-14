/**
 * Rule engine (doc 02 §D, doc 03 "Transfers"). Derives merchant, category and
 * the rule-based transfer flag from raw_description. Pure given the rule set,
 * so `recategorize` can always rebuild every derived column.
 */
import type { Clock, DB } from '../store/db.js';
import { DEFAULT_RULES, USER_RULE_PRIORITY } from './default-rules.js';
import { formerName, foldText, normalizeMerchant } from './merchants.js';
import { linearMatcher } from './safe-regex.js';
import { logError } from '../log.js';
import { sha256 } from '../ingest/natural-key.js';

export interface Enrichment {
  merchant: string | null;
  category: string | null;
  category_source: string | null;
  is_transfer: 0 | 1;
  transfer_source: string | null;
}

/** Id of a user rule: a hash of what it matches and assigns, so adding the same rule twice updates one row. */
export function userRuleId(matchType: string, pattern: string, category: string): string {
  return `r_${sha256(`${matchType}|${pattern}|${category}`).slice(0, 12)}`;
}

export const NO_ENRICHMENT: Enrichment = { merchant: null, category: null, category_source: null, is_transfer: 0, transfer_source: null };

export type MatchType = 'merchant_exact' | 'merchant_contains' | 'description_regex' | 'transaction_id';

interface RuleRow {
  rule_id: string;
  match_type: MatchType;
  pattern: string;
  category: string;
  priority: number;
  /** 0 for the shipped defaults. User patterns must run in linear time (safe-regex.ts). */
  is_user_defined?: number;
}

interface CompiledRule extends RuleRow {
  /**
   * `folded`: foldText(merchant ?? raw). `former`: the name before a later alias table renamed the merchant, if it
   * did. A user's merchant rule matches either, so it keeps working when a new version learns a better name.
   * Both are computed once per description rather than once per rule.
   */
  test: (merchant: string | null, raw: string, folded: string, former: string | null) => boolean;
}

export class RuleError extends Error {
  override name = 'RuleError';
}

export function compileRule(r: RuleRow): CompiledRule {
  const p = foldText(r.pattern);
  const user = r.is_user_defined !== 0;
  switch (r.match_type) {
    case 'transaction_id':
      // Looked up by id (Categorizer.byId), never matched against text.
      return { ...r, test: () => false };
    case 'merchant_exact':
      return { ...r, test: (m, _raw, folded, former) => m !== null && (folded === p || (user && former === p)) };
    case 'merchant_contains':
      return { ...r, test: (_m, _raw, folded, former) => folded.includes(p) || (user && former !== null && former.includes(p)) };
    case 'description_regex': {
      // The shipped defaults are our own fixed patterns (literal alternations, no nested
      // quantifiers), so they use the faster backtracking engine; only patterns from
      // set_category_rule need the linear-time guarantee.
      if (r.is_user_defined === 0) {
        const re = new RegExp(r.pattern, 'i');
        return { ...r, test: (_m, raw) => re.test(raw) };
      }
      let match: (text: string) => boolean;
      try {
        match = linearMatcher(r.pattern);
      } catch (err) {
        throw new RuleError(`invalid regular expression ${JSON.stringify(r.pattern)}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { ...r, test: (_m, raw) => match(raw) };
    }
  }
}

export class Categorizer {
  private constructor(
    private readonly rules: readonly CompiledRule[],
    private readonly transferCategories: ReadonlySet<string>,
    /** Rules for one transaction each; they win over every other rule. */
    private readonly byId: ReadonlyMap<string, CompiledRule>,
  ) {}

  static load(db: DB): Categorizer {
    // Lower priority wins; among the user's own the newest wins, so a user can refine. Shipped rules go by id, never by
    // date: one added by a later version would otherwise win in an upgraded database and lose in a new one.
    const rows = db
      .prepare(`SELECT rule_id, match_type, pattern, category, priority, is_user_defined FROM category_rules ORDER BY priority, is_user_defined DESC, CASE is_user_defined WHEN 0 THEN NULL ELSE created_at END DESC, rule_id`)
      .all() as RuleRow[];
    const rules = rows.flatMap((r) => {
      try {
        return [compileRule(r)];
      } catch (err) {
        // The rule id, not its pattern: a pattern can name a merchant.
        logError(`skipping rule ${r.rule_id}`, err instanceof RuleError ? new RuleError('pattern cannot be used') : err);
        return [];
      }
    });
    const transfers = db.prepare(`SELECT name FROM categories WHERE is_transfer = 1`).all() as { name: string }[];
    // Newest first in `rules`, so the first seen for an id is the one that counts.
    const byId = new Map<string, CompiledRule>();
    for (const r of rules) if (r.match_type === 'transaction_id' && !byId.has(r.pattern)) byId.set(r.pattern, r);
    return new Categorizer(
      rules.filter((r) => r.match_type !== 'transaction_id'),
      new Set(transfers.map((t) => t.name)),
      byId,
    );
  }

  /** `id`: the stored transaction the text belongs to, when there is one, so a rule for that transaction applies. */
  categorize(raw: string, id?: string): Enrichment {
    const merchant = normalizeMerchant(raw);
    const folded = foldText(merchant ?? raw);
    const former = formerName(raw);
    const rule = (id === undefined ? undefined : this.byId.get(id)) ?? this.rules.find((r) => r.test(merchant, raw, folded, former));
    if (!rule) return { ...NO_ENRICHMENT, merchant };
    const transfer = this.transferCategories.has(rule.category);
    return {
      merchant,
      category: rule.category,
      category_source: `rule:${rule.rule_id}`,
      is_transfer: transfer ? 1 : 0,
      transfer_source: transfer ? `rule:${rule.rule_id}` : null,
    };
  }
}

/**
 * Upserts the shipped default rules and retires defaults no longer shipped. User rules are never touched.
 * Returns true when the stored defaults changed (a new version, or a new database).
 */
export function seedDefaultRules(db: DB, clock: Clock): boolean {
  const now = clock();
  const upsert = db.prepare(
    `INSERT INTO category_rules (rule_id, match_type, pattern, category, priority, is_user_defined, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(rule_id) DO UPDATE SET match_type = excluded.match_type, pattern = excluded.pattern,
       category = excluded.category, priority = excluded.priority
     WHERE is_user_defined = 0`,
  );
  const snapshot = (): string =>
    JSON.stringify(db.prepare(`SELECT rule_id, match_type, pattern, category, priority FROM category_rules WHERE is_user_defined = 0 ORDER BY rule_id`).all());
  return db.transaction((): boolean => {
    const before = snapshot();
    for (const r of DEFAULT_RULES) upsert.run(r.rule_id, r.match_type, r.pattern, r.category, r.priority, now);
    const keep = new Set(DEFAULT_RULES.map((r) => r.rule_id));
    const existing = db.prepare(`SELECT rule_id FROM category_rules WHERE is_user_defined = 0`).all() as { rule_id: string }[];
    const del = db.prepare(`DELETE FROM category_rules WHERE rule_id = ?`);
    for (const { rule_id } of existing) if (!keep.has(rule_id)) del.run(rule_id);
    return snapshot() !== before;
  }).immediate();
}

export { USER_RULE_PRIORITY };
