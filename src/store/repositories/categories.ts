import type { Clock, DB } from '../db.js';
import { ConfigError } from '../../config.js';
import { DEFAULT_CATEGORIES } from '../../categorize/default-categories.js';

export interface CategoryRow {
  name: string;
  parent: string | null;
  is_discretionary: 0 | 1;
  is_transfer: 0 | 1;
  is_sensitive: 0 | 1;
  cra_line: string | null;
  created_at: string;
}

/**
 * Idempotent: inserts any default category that is missing. One the user had made at the top level before it shipped
 * ("Insurance") becomes the shipped one, with its place in the tree, unless it has sub-categories of its own (the
 * tree is two levels deep). Its transactions and rules go by name, so they are untouched. One that differs only in
 * upper and lower case ("pets") is renamed to the shipped name first: two spellings would split its spending.
 */
export function seedDefaultCategories(db: DB, clock: Clock): void {
  const insert = db.prepare(
    `INSERT INTO categories (name, parent, is_discretionary, is_transfer, is_sensitive, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO NOTHING`,
  );
  const adopt = db.prepare(
    `UPDATE categories SET parent = ?, is_discretionary = ?
     WHERE name = ? AND parent IS NULL AND NOT EXISTS (SELECT 1 FROM categories child WHERE child.parent = categories.name)`,
  );
  const spellings = db.prepare(`SELECT name FROM categories WHERE name <> ? AND lower(name) = lower(?)`);
  const moveTo = [
    db.prepare(`UPDATE transactions SET category = ? WHERE category = ?`),
    db.prepare(`UPDATE category_rules SET category = ? WHERE category = ?`),
    db.prepare(`UPDATE categories SET parent = ? WHERE parent = ?`),
  ];
  const drop = db.prepare(`DELETE FROM categories WHERE name = ?`);
  const now = clock();
  db.transaction(() => {
    // Parents come before their leaves in DEFAULT_CATEGORIES, so FKs hold.
    for (const c of DEFAULT_CATEGORIES) {
      insert.run(c.name, c.parent, c.isDiscretionary ? 1 : 0, c.isTransfer ? 1 : 0, c.isSensitive ? 1 : 0, now);
      for (const { name } of spellings.all(c.name, c.name) as { name: string }[]) {
        for (const move of moveTo) move.run(c.name, name);
        drop.run(name);
      }
      if (c.parent !== null) adopt.run(c.parent, c.isDiscretionary ? 1 : 0, c.name);
    }
  }).immediate();
}

/**
 * Applies the user's `sensitive_categories` setting (doc 06 §2.1). Every name
 * must be an existing category, upper or lower case; unknown names throw rather
 * than being ignored, since the merchants they were meant to hide would show.
 *
 * Naming every shipped sub-category of a group (the default does, for Health)
 * means the group: a purchase filed under Health itself, or under a
 * sub-category the user added to it, is as revealing as one under Pharmacy.
 */
export function applySensitiveCategories(db: DB, names: readonly string[]): void {
  const stored = listCategories(db).map((c) => c.name);
  const known = new Map([...stored.map((n): [string, string] => [n.toLowerCase(), n]), ...stored.map((n): [string, string] => [n, n])]);
  const unknown = names.filter((n) => !known.has(n) && !known.has(n.toLowerCase()));
  if (unknown.length > 0) {
    throw new ConfigError(`config/settings.json: sensitive_categories names unknown categories: ${unknown.join(', ')}. The names are: ${stored.join(', ')}`);
  }
  const exact = names.map((n) => known.get(n) ?? known.get(n.toLowerCase()) ?? n);
  for (const group of new Set(DEFAULT_CATEGORIES.flatMap((c) => (c.isSensitive && c.parent !== null ? [c.parent] : [])))) {
    if (DEFAULT_CATEGORIES.every((c) => c.parent !== group || exact.includes(c.name))) exact.push(group);
  }
  db.transaction(() => {
    db.prepare(`UPDATE categories SET is_sensitive = 0`).run();
    const mark = db.prepare(`UPDATE categories SET is_sensitive = 1 WHERE name = ? OR parent = ?`);
    for (const n of exact) mark.run(n, n);
  }).immediate();
}

export function listCategories(db: DB): CategoryRow[] {
  return db.prepare(`SELECT * FROM categories ORDER BY COALESCE(parent, name), parent IS NOT NULL, name`).all() as CategoryRow[];
}

export const isShippedCategory = (name: string): boolean => DEFAULT_CATEGORIES.some((c) => c.name === name);

/**
 * Drops a category the user made once nothing uses it: no transaction, rule or sub-category, and not named in `keep`
 * (the sensitive_categories setting, which must name existing ones). A misspelt name would otherwise stay in the list
 * for good. Its own top-level category goes too when that leaves it empty. Returns the names dropped.
 */
export function dropUnusedCategory(db: DB, name: string, keep: readonly string[]): string[] {
  if (isShippedCategory(name) || keep.some((k) => k.toLowerCase() === name.toLowerCase())) return [];
  const row = db
    .prepare(
      `SELECT parent FROM categories c WHERE name = ? AND NOT EXISTS (SELECT 1 FROM transactions WHERE category = c.name)
         AND NOT EXISTS (SELECT 1 FROM category_rules WHERE category = c.name) AND NOT EXISTS (SELECT 1 FROM categories k WHERE k.parent = c.name)`,
    )
    .get(name) as { parent: string | null } | undefined;
  if (!row) return [];
  db.prepare(`DELETE FROM categories WHERE name = ?`).run(name);
  return [name, ...(row.parent === null ? [] : dropUnusedCategory(db, row.parent, keep))];
}

/** Moves every transaction, rule and sub-category of `from` to `to`, which is created with the same place and flags if new, and deletes `from`. */
export function renameCategory(db: DB, from: string, to: string): { transactions: number; rules: number } {
  db.prepare(
    `INSERT INTO categories (name, parent, is_discretionary, is_transfer, is_sensitive, cra_line, created_at)
     SELECT ?, parent, is_discretionary, is_transfer, is_sensitive, cra_line, created_at FROM categories WHERE name = ? ON CONFLICT(name) DO NOTHING`,
  ).run(to, from);
  const transactions = db.prepare(`UPDATE transactions SET category = ? WHERE category = ?`).run(to, from).changes;
  const rules = db.prepare(`UPDATE category_rules SET category = ? WHERE category = ?`).run(to, from).changes;
  db.prepare(`UPDATE categories SET parent = ? WHERE parent = ?`).run(to, from);
  db.prepare(`DELETE FROM categories WHERE name = ?`).run(from);
  return { transactions, rules };
}
