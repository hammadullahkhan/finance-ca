import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { decodeText } from './ingest/parsers/shared/decode.js';

/**
 * config/settings.json (doc 06 §2.1). Every path is resolved against the
 * home directory: `--home <dir>`, else $CANADIAN_FINANCE_HOME, else cwd (parsed in src/cli.ts).
 */
/** Canadian province and territory codes. Tax figures exist only for the ones in the rules data. */
export const PROVINCES = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'] as const;

/** A settings file the server cannot use; the message names the file and each problem. */
export class ConfigError extends Error {
  override name = 'ConfigError';
}

/**
 * A leading `~` as the user's home folder. A shell expands it, but a client's
 * config file has no shell: "~/finance" would become a new folder named "~"
 * under whatever folder the client started in.
 */
export const expandHome = (p: string): string => (/^~(?=$|[\\/])/.test(p) ? join(homedir(), p.slice(1)) : p);

export const SettingsSchema = z
  .object({
    statements_dir: z.string().default('./statements'),
    inbox_dir: z.string().default('./statements/inbox'),
    province: z.enum(PROVINCES).default('ON'),
    sensitive_categories: z.array(z.string()).default(['Pharmacy', 'Dental', 'Vision', 'Practitioners']),
    redact_merchants: z.boolean().default(false),
  })
  .strict();

export type Settings = z.infer<typeof SettingsSchema>;

export interface ResolvedConfig {
  home: string;
  dbPath: string;
  statementsDir: string;
  inboxDir: string;
  settings: Settings;
}

export function loadConfig(home: string): ResolvedConfig {
  const file = join(home, 'config', 'settings.json');
  let raw: unknown = {};
  if (existsSync(file)) {
    try {
      // Windows tools save text with a byte order mark, or as UTF-16.
      raw = JSON.parse(decodeText(readFileSync(file)));
    } catch (err) {
      throw new ConfigError(`${file} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }
  const parsed = SettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  - ${i.path.length > 0 ? i.path.join('.') : '(top level)'}: ${i.message}`);
    throw new ConfigError(`${file} has ${problems.length === 1 ? 'a problem' : `${problems.length} problems`}:\n${problems.join('\n')}`);
  }
  const settings = parsed.data;
  const abs = (given: string): string => {
    const p = expandHome(given);
    return isAbsolute(p) ? p : resolve(home, p);
  };
  return {
    home,
    dbPath: join(home, 'data', 'finance.db'),
    statementsDir: abs(settings.statements_dir),
    inboxDir: abs(settings.inbox_dir),
    settings,
  };
}
