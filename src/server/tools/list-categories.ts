import { z } from 'zod';
import { defineTool } from '../tool.js';
import { redactor, sensitiveInput, whenSet } from './shared.js';

export const listCategoriesTool = defineTool({
  name: 'list_categories',
  description:
    'Returns the two-level spending category tree with the number of transactions in each category. ' +
    'Flags, present only when true, show which categories count as transfers between your own accounts (excluded from spending), ' +
    'which are discretionary, and which are sensitive (merchant names redacted in other tools by default). user_rules_count is ' +
    'the number of rules added with set_category_rule; include_rules lists them with the rule_id remove_category_rule takes. ' +
    'A rule for a sensitive category shows its pattern only with include_sensitive_detail.',
  inputSchema: { include_rules: z.boolean().default(false).describe('Also list the rules you added (user_rules).'), ...sensitiveInput },
  handler: (ctx, a) => {
    const rows = ctx.db
      .prepare(
        `SELECT c.name, c.parent, c.is_discretionary, c.is_transfer, c.is_sensitive, c.cra_line,
                (SELECT COUNT(*) FROM transactions t WHERE t.category = c.name OR (c.name = 'Uncategorized' AND t.category IS NULL)) AS txn_count
         FROM categories c
         ORDER BY c.rowid`, // insertion order = the order in doc 03
      )
      .all() as {
      name: string;
      parent: string | null;
      is_discretionary: number;
      is_transfer: number;
      is_sensitive: number;
      cra_line: string | null;
      txn_count: number;
    }[];

    const parents = rows.filter((r) => r.parent === null);
    // A rule's pattern is usually a merchant name: for a health category it is what redaction hides elsewhere.
    const redact = redactor(ctx, a.include_sensitive_detail);
    const rules = ctx.db
      .prepare(`SELECT rule_id, match_type, pattern, category, created_at FROM category_rules WHERE is_user_defined = 1 ORDER BY created_at, rule_id`)
      .all() as { rule_id: string; match_type: string; pattern: string; category: string; created_at: string }[];
    return {
      user_rules_count: rules.length,
      ...(a.include_rules
        ? {
            user_rules: rules.map((r) => {
              const hide = redact(r.category).hideText;
              return { rule_id: r.rule_id, match_type: r.match_type, pattern: hide ? null : r.pattern, category: r.category, ...whenSet({ pattern_redacted: hide }), added: r.created_at.slice(0, 10) };
            }),
          }
        : {}),
      categories: parents.map((p) => ({
        name: p.name,
        children: rows
          .filter((r) => r.parent === p.name)
          .map((c) => ({
            name: c.name,
            txn_count: c.txn_count,
            ...whenSet({ is_discretionary: c.is_discretionary === 1, is_transfer: c.is_transfer === 1, is_sensitive: c.is_sensitive === 1, cra_line: c.cra_line }),
          })),
      })),
    };
  },
});
