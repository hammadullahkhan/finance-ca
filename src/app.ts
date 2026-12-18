import { existsSync, mkdirSync } from 'node:fs';
import { isAbsolute, relative } from 'node:path';
import { refreshRecurring } from './analysis/recurring.js';
import { seedDefaultRules } from './categorize/engine.js';
import { MERCHANT_FINGERPRINT } from './categorize/merchants.js';
import { recategorizeAll } from './categorize/recategorize.js';
import { detectTransfers } from './categorize/transfers.js';
import { loadConfig } from './config.js';
import { loadRules } from './rules/loader.js';
import type { AppContext } from './server/context.js';
import { openDatabase, systemClock, unopenable, type Clock, type DB } from './store/db.js';
import { applySensitiveCategories, seedDefaultCategories } from './store/repositories/categories.js';

/**
 * Raise when transfer pairing or recurring detection changes what it finds: both store their result, which an
 * existing database would otherwise keep until the next import.
 */
const DERIVATION_VERSION = '2';

/** Opens the database, seeds categories and applies settings. Used by index.ts and tests. */
export function createApp(home: string, opts: { clock?: Clock; dbPath?: string; rulesDir?: string; filesDir?: string } = {}): AppContext {
  const config = loadConfig(home, process.env, opts.filesDir);
  const clock = opts.clock ?? systemClock;
  const dbPath = opts.dbPath ?? config.dbPath;
  const firstRun = opts.dbPath === undefined && !existsSync(dbPath);
  const db = openDatabase(dbPath);
  // A new data folder gets its inbox, and so does an inbox folder chosen in the settings. One that is missing beside
  // an existing database is left for list_pending_statements to report: it was moved or renamed, and an empty new one
  // would hide that.
  const inbox = relative(config.filesDir, config.inboxDir);
  if (firstRun && (config.inboxChosen || (!inbox.startsWith('..') && !isAbsolute(inbox)))) mkdirSync(config.inboxDir, { recursive: true });
  try {
    prepare(db, clock, config.settings.sensitive_categories);
  } catch (err) {
    db.close(); // the caller may try again (src/index.ts)
    throw unopenable(dbPath, err) ?? err;
  }
  const rules = loadRules(opts.rulesDir);
  for (const p of rules.problems) console.error(`rules data ${p.file} not loaded: ${p.error}`);
  return { db, config, clock, rules };
}

/** Brings the stored categories, default rules and what is derived from them up to this version. */
function prepare(db: DB, clock: Clock, sensitiveCategories: readonly string[]): void {
  seedDefaultCategories(db, clock);
  // New or changed default rules (a newer version) re-derive everything an applied recategorize
  // does: categories, transfer pairs (which need a transfer category) and recurring charges (which
  // store their rows' category). So a health charge stored before its rule existed is redacted
  // everywhere without the user running recategorize.
  // The same goes for merchant names when the alias table or the normalizer changes.
  // And when this version pairs transfers or finds recurring charges differently.
  const derivedBy = `${MERCHANT_FINGERPRINT}|${DERIVATION_VERSION}`;
  const derivationChanged = db.prepare(`SELECT value FROM schema_meta WHERE key = 'merchant_fingerprint'`).pluck().get() !== derivedBy;
  if (seedDefaultRules(db, clock) || derivationChanged) {
    recategorizeAll(db, { dryRun: false });
    detectTransfers(db);
    refreshRecurring(db, clock);
    db.prepare(`INSERT INTO schema_meta (key, value) VALUES ('merchant_fingerprint', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(derivedBy);
  }
  applySensitiveCategories(db, sensitiveCategories);
}
