import { seedDefaultRules } from './categorize/engine.js';
import { loadConfig } from './config.js';
import type { AppContext } from './server/context.js';
import { openDatabase, systemClock, type Clock } from './store/db.js';
import { applySensitiveCategories, seedDefaultCategories } from './store/repositories/categories.js';

/** Opens the database, seeds categories and applies settings. Used by index.ts and tests. */
export function createApp(home: string, opts: { clock?: Clock; dbPath?: string } = {}): AppContext {
  const config = loadConfig(home);
  const clock = opts.clock ?? systemClock;
  const db = openDatabase(opts.dbPath ?? config.dbPath);
  seedDefaultCategories(db, clock);
  seedDefaultRules(db, clock);
  applySensitiveCategories(db, config.settings.sensitive_categories);
  return { db, config, clock };
}
