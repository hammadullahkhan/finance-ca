import { refreshRecurring } from './analysis/recurring.js';
import { seedDefaultRules } from './categorize/engine.js';
import { recategorizeAll } from './categorize/recategorize.js';
import { detectTransfers } from './categorize/transfers.js';
import { loadConfig } from './config.js';
import { loadRules } from './rules/loader.js';
import type { AppContext } from './server/context.js';
import { openDatabase, systemClock, type Clock } from './store/db.js';
import { applySensitiveCategories, seedDefaultCategories } from './store/repositories/categories.js';

/** Opens the database, seeds categories and applies settings. Used by index.ts and tests. */
export function createApp(home: string, opts: { clock?: Clock; dbPath?: string; rulesDir?: string } = {}): AppContext {
  const config = loadConfig(home);
  const clock = opts.clock ?? systemClock;
  const db = openDatabase(opts.dbPath ?? config.dbPath);
  seedDefaultCategories(db, clock);
  // New or changed default rules (a newer version) re-derive everything an applied recategorize
  // does: categories, transfer pairs (which need a transfer category) and recurring charges (which
  // store their rows' category). So a health charge stored before its rule existed is redacted
  // everywhere without the user running recategorize.
  if (seedDefaultRules(db, clock)) {
    recategorizeAll(db, { dryRun: false });
    detectTransfers(db);
    refreshRecurring(db, clock);
  }
  applySensitiveCategories(db, config.settings.sensitive_categories);
  const rules = loadRules(opts.rulesDir);
  for (const p of rules.problems) console.error(`rules data ${p.file} not loaded: ${p.error}`);
  return { db, config, clock, rules };
}
