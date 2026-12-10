import { defineTool } from '../tool.js';

export const listCategoriesTool = defineTool({
  name: 'list_categories',
  description:
    'Returns the two-level spending category tree with the number of transactions in each category. ' +
    'Flags show which categories count as transfers between your own accounts (excluded from spending) ' +
    'and which are sensitive (merchant names redacted in other tools by default).',
  inputSchema: {},
  handler: (ctx) => {
    const rows = ctx.db
      .prepare(
        `SELECT c.name, c.parent, c.is_discretionary, c.is_transfer, c.is_sensitive, c.cra_line,
                (SELECT COUNT(*) FROM transactions t WHERE t.category = c.name) AS txn_count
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
    return {
      categories: parents.map((p) => ({
        name: p.name,
        children: rows
          .filter((r) => r.parent === p.name)
          .map((c) => ({
            name: c.name,
            is_discretionary: c.is_discretionary === 1,
            is_transfer: c.is_transfer === 1,
            is_sensitive: c.is_sensitive === 1,
            cra_line: c.cra_line,
            txn_count: c.txn_count,
          })),
      })),
    };
  },
});
