import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';

/**
 * config/settings.json (doc 06 §2.1). Every path is resolved against the
 * home directory: `--home <dir>`, else $CANADIAN_FINANCE_HOME, else cwd (parsed in src/cli.ts).
 */
export const SettingsSchema = z
  .object({
    statements_dir: z.string().default('./statements'),
    inbox_dir: z.string().default('./statements/inbox'),
    province: z.string().length(2).default('ON'),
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
  const raw: unknown = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  const settings = SettingsSchema.parse(raw);
  const abs = (p: string): string => (isAbsolute(p) ? p : resolve(home, p));
  return {
    home,
    dbPath: join(home, 'data', 'finance.db'),
    statementsDir: abs(settings.statements_dir),
    inboxDir: abs(settings.inbox_dir),
    settings,
  };
}
