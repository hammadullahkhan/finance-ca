import type { ResolvedConfig } from '../config.js';
import type { RulesRegistry } from '../rules/loader.js';
import type { Clock, DB } from '../store/db.js';

/** Everything a tool handler may touch. No network client exists here, by design. */
export interface AppContext {
  db: DB;
  config: ResolvedConfig;
  clock: Clock;
  /** Versioned rules data (doc 05 §1), loaded once at start. */
  rules: RulesRegistry;
}
