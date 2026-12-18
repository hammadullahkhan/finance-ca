import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { defaultFilesFolder, documentsFolder, syncWarning } from './default-folders.js';
import { decodeText } from './ingest/parsers/shared/decode.js';

/**
 * config/settings.json (doc 06 §2.1). The home directory (`--home <dir>`, else $CANADIAN_FINANCE_HOME, parsed in
 * src/cli.ts) holds the settings and the database. The user's files (statements, inbox, exports) are in the files
 * folder: the home directory itself, or with no folder chosen Documents/finance-ca while home is a local application
 * folder (src/default-folders.ts). Relative paths in settings resolve against the files folder. Statements go in its
 * inbox folder.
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

/**
 * The inbox is one level down from the files folder (Documents/finance-ca/inbox), and is also the statements folder:
 * every file ingest_statement reads is in it or in a folder inside it.
 */
const INBOX = './inbox';
/** The layout before the inbox moved up: a folder set up then keeps it, rather than looking in a new, empty inbox. */
const OLD_STATEMENTS = './statements';
const OLD_INBOX = './statements/inbox';

export const SettingsSchema = z
  .object({
    statements_dir: z.string().default(INBOX),
    inbox_dir: z.string().default(INBOX),
    province: z.enum(PROVINCES).default('ON'),
    sensitive_categories: z.array(z.string()).default(['Pharmacy', 'Dental', 'Vision', 'Practitioners']),
    redact_merchants: z.boolean().default(false),
  })
  .strict();

export type Settings = z.infer<typeof SettingsSchema>;

/** Where settings.province came from: nothing set means Ontario is assumed, which tools then say. */
export type ProvinceSource = 'extension_setting' | 'settings_file' | 'default';

export interface ResolvedConfig {
  home: string;
  /** Statements, the inbox and exports: home, or Documents/finance-ca when no data folder was chosen. */
  filesDir: string;
  /** Set when the database folder is synced to the cloud (src/default-folders.ts). */
  storageWarning: string | null;
  dbPath: string;
  statementsDir: string;
  inboxDir: string;
  /** File paths in tool input and output are relative to this: filesDir, or the folder holding a chosen inbox. */
  pathsBase: string;
  /** The inbox came from the Inbox folder setting. */
  inboxChosen: boolean;
  settings: Settings;
  provinceSource: ProvinceSource;
}

/** Set by the Claude Desktop extension from its Province field; empty when the field is left blank. */
export const PROVINCE_ENV = 'CANADIAN_FINANCE_PROVINCE';
/** The Inbox folder setting: statements and documents are read from it, while the database and exports stay put. */
export const INBOX_ENV = 'CANADIAN_FINANCE_INBOX';

/** For an answer that rests on a province nobody set. */
export const provinceAssumed = (province: string): string =>
  `No province is set, so ${province} is assumed. If the user lives elsewhere, ask which and pass it as province; it is set ` +
  "for good in the extension's Province field, or as province in config/settings.json.";

export function loadConfig(home: string, env: Readonly<Record<string, string | undefined>> = process.env, filesDir: string = home): ResolvedConfig {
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
  const named = (key: string): boolean => typeof raw === 'object' && raw !== null && key in raw;
  if (!named('statements_dir') && !named('inbox_dir') && !existsSync(resolve(filesDir, INBOX)) && existsSync(resolve(filesDir, OLD_INBOX))) {
    settings.statements_dir = OLD_STATEMENTS;
    settings.inbox_dir = OLD_INBOX;
  }
  let provinceSource: ProvinceSource = typeof raw === 'object' && raw !== null && 'province' in raw ? 'settings_file' : 'default';
  // A client that leaves a blank field unsubstituted passes the placeholder itself.
  const given = (env[PROVINCE_ENV] ?? '').trim().toUpperCase();
  if (given !== '' && !given.startsWith('${USER_CONFIG.')) {
    const province = PROVINCES.find((p) => p === given);
    if (province === undefined) {
      throw new ConfigError(
        `the Province setting (${PROVINCE_ENV}) is "${given.slice(0, 20)}", which is not a province or territory code: one of ${PROVINCES.join(', ')}`, // not-a-figure: characters shown
      );
    }
    settings.province = province;
    provinceSource = 'extension_setting';
  }
  const abs = (given: string): string => {
    const p = expandHome(given);
    return isAbsolute(p) ? p : resolve(filesDir, p);
  };
  const dbPath = join(home, 'data', 'finance.db');
  // The Inbox folder setting wins over the settings file. Blank, or a client's unsubstituted placeholder, means none.
  const inboxGiven = (env[INBOX_ENV] ?? '').trim();
  let inbox: string | null = null;
  if (inboxGiven !== '' && !/^\$\{user_config\.[\w]+\}$/i.test(inboxGiven)) {
    // The extension's default is ${DOCUMENTS}/finance-ca/inbox; a client that passes it on unfilled still gets Documents.
    const p = expandHome(inboxGiven.replace(/^\$\{DOCUMENTS\}(?=[\\/]|$)/, () => documentsFolder(env)));
    if (/^(%\w+%|\$\w+|\$\{[\w.]+\})/.test(p) || !isAbsolute(p)) {
      throw new ConfigError(`the Inbox folder setting (${INBOX_ENV}) is "${inboxGiven.slice(0, 80)}": give the full path of a folder (or start it with ~ for your home folder)`); // not-a-figure: characters shown
    }
    inbox = resolve(p);
    // The extension shows Documents/finance-ca/inbox in the field, the default. With a data folder chosen, that
    // folder's own inbox is the one meant, unless the user typed another.
    const fold = (f: string): string => (process.platform === 'win32' ? resolve(f).toLowerCase() : resolve(f));
    if (filesDir === home && fold(inbox) === fold(join(defaultFilesFolder(documentsFolder(env)), INBOX))) inbox = null;
  }
  return {
    home,
    filesDir,
    storageWarning: syncWarning(dirname(dbPath), env),
    dbPath,
    statementsDir: inbox ?? abs(settings.statements_dir),
    inboxDir: inbox ?? abs(settings.inbox_dir),
    pathsBase: inbox !== null ? dirname(inbox) : filesDir,
    inboxChosen: inbox !== null,
    settings,
    provinceSource,
  };
}
