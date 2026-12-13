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

/** Idempotent: inserts any default category that is missing, changes nothing else. */
export function seedDefaultCategories(db: DB, clock: Clock): void {
  const insert = db.prepare(
    `INSERT INTO categories (name, parent, is_discretionary, is_transfer, is_sensitive, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(name) DO NOTHING`,
  );
  const now = clock();
  db.transaction(() => {
    // Parents come before their leaves in DEFAULT_CATEGORIES, so FKs hold.
    for (const c of DEFAULT_CATEGORIES) {
      insert.run(c.name, c.parent, c.isDiscretionary ? 1 : 0, c.isTransfer ? 1 : 0, c.isSensitive ? 1 : 0, now);
    }
  }).immediate();
}

/**
 * Applies the user's `sensitive_categories` setting (doc 06 §2.1). Every name
 * must be an existing category, upper or lower case; unknown names throw rather
 * than being ignored, since the merchants they were meant to hide would show.
 */
export function applySensitiveCategories(db: DB, names: readonly string[]): void {
  const stored = listCategories(db).map((c) => c.name);
  const known = new Map([...stored.map((n): [string, string] => [n.toLowerCase(), n]), ...stored.map((n): [string, string] => [n, n])]);
  const unknown = names.filter((n) => !known.has(n) && !known.has(n.toLowerCase()));
  if (unknown.length > 0) {
    throw new ConfigError(`config/settings.json: sensitive_categories names unknown categories: ${unknown.join(', ')}. The names are: ${stored.join(', ')}`);
  }
  const exact = names.map((n) => known.get(n) ?? known.get(n.toLowerCase()) ?? n);
  db.transaction(() => {
    db.prepare(`UPDATE categories SET is_sensitive = 0`).run();
    const mark = db.prepare(`UPDATE categories SET is_sensitive = 1 WHERE name = ? OR parent = ?`);
    for (const n of exact) mark.run(n, n);
  }).immediate();
}

export function listCategories(db: DB): CategoryRow[] {
  return db.prepare(`SELECT * FROM categories ORDER BY COALESCE(parent, name), parent IS NOT NULL, name`).all() as CategoryRow[];
}
