/**
 * Where the server keeps things when no data folder is chosen, and whether a folder is synced to the cloud.
 *
 * Two places, for two reasons. The user's files (statements, the inbox, exports) go in Documents, where people
 * look for them. The database goes in a local folder that no sync service touches: OneDrive,
 * Dropbox or iCloud copy a database while SQLite writes it and its -wal and -shm files, which can damage it, and
 * they put every transaction in the cloud. Documents itself is often synced (Windows moves it into OneDrive), which
 * is harmless for statement files.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';

export const APP_FOLDER = 'finance-ca';

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The database's folder, which no sync service touches. On Windows it is .finance-ca in the user's profile, not
 * %LOCALAPPDATA%: a packaged app such as Claude Desktop has its AppData writes, and those of the programs it starts,
 * redirected into its own package folder, which Windows deletes with the app. The profile folder itself is not synced
 * (OneDrive moves Desktop, Documents and Pictures, not the profile).
 */
export function defaultHome(env: Env = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  if (platform === 'win32') return join(home, `.${APP_FOLDER}`);
  if (platform === 'darwin') return join(home, 'Library', 'Application Support', APP_FOLDER);
  return join(env['XDG_DATA_HOME'] ?? join(home, '.local', 'share'), APP_FOLDER);
}

/** %NAME% in a Windows registry path, from the environment; null if one is not set. */
const expandWindows = (p: string, env: Env): string | null => {
  let missing = false;
  const out = p.replace(/%([^%]+)%/g, (_m, name: string) => {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
    const v = key === undefined ? undefined : env[key];
    if (v === undefined) missing = true;
    return v ?? '';
  });
  return missing ? null : out;
};

/**
 * Reads Windows' own record of the Documents folder. It is often not %USERPROFILE%\Documents: OneDrive moves it, and
 * its name is in the user's language ("Documentos"). reg.exe reads the local registry; the server starts no other program.
 */
function windowsDocuments(env: Env): string | null {
  const reg = join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'reg.exe');
  try {
    const out = execFileSync(reg, ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Personal'], {
      encoding: 'utf8',
      timeout: 5000, // not-a-figure: milliseconds
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return parseRegPersonal(out, env);
  } catch {
    return null;
  }
}

/** The Personal (Documents) value from `reg query` output. */
export function parseRegPersonal(output: string, env: Env): string | null {
  const m = /^\s*Personal\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/m.exec(output);
  if (!m?.[1]) return null;
  const p = expandWindows(m[1], env);
  return p !== null && win32.isAbsolute(p) ? p : null;
}

/** Windows or POSIX path rules, by the path's own form: a drive letter or a backslash is Windows. */
const rulesFor = (p: string): typeof win32 => (/^[A-Za-z]:|\\/.test(p) ? win32 : posix);

/** XDG_DOCUMENTS_DIR from ~/.config/user-dirs.dirs, which names Documents in the user's language. */
function xdgDocuments(env: Env, home: string): string | null {
  const file = join(env['XDG_CONFIG_HOME'] ?? join(home, '.config'), 'user-dirs.dirs');
  if (!existsSync(file)) return null;
  const m = /^XDG_DOCUMENTS_DIR="(.+)"\s*$/m.exec(readFileSync(file, 'utf8'));
  if (!m?.[1]) return null;
  const p = m[1].replace(/^\$HOME(?=\/|$)/, home);
  return isAbsolute(p) && resolve(p) !== resolve(home) ? p : null;
}

/** The user's Documents folder. */
export function documentsFolder(env: Env = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  const found = platform === 'win32' ? windowsDocuments(env) : platform === 'darwin' ? null : xdgDocuments(env, home);
  return found ?? join(home, 'Documents');
}

/** Statements, the inbox and exports, when no data folder is chosen. */
export const defaultFilesFolder = (documents: string = documentsFolder()): string => join(documents, APP_FOLDER);

/** Folder names sync clients use, and the service each belongs to. */
const SYNCED_NAME: readonly [RegExp, string][] = [
  [/^OneDrive( - .+)?$/i, 'OneDrive'],
  [/^OneDrive-.+$/i, 'OneDrive'], // macOS: ~/Library/CloudStorage/OneDrive-Personal
  [/^Dropbox( \(.+\))?$/i, 'Dropbox'],
  [/^Dropbox-.+$/i, 'Dropbox'],
  [/^(iCloud ?Drive|Mobile Documents)$/i, 'iCloud'],
  [/^(Google ?Drive|My Drive)$/i, 'Google Drive'],
  [/^GoogleDrive-.+$/i, 'Google Drive'],
  [/^Box( Sync)?$/i, 'Box'],
];

/**
 * The sync service whose folder holds `path`, or null. By folder name, and by the OneDrive folders Windows names in
 * the environment (a business OneDrive can have any name).
 */
export function syncedBy(path: string, env: Env = process.env): string | null {
  const p = rulesFor(path);
  const full = p.resolve(path);
  for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const root = env[name];
    if (root === undefined || root === '' || rulesFor(root) !== p) continue;
    const rel = p.relative(p.resolve(root), full);
    if (rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel))) return 'OneDrive';
  }
  for (const part of full.split(/[\\/]/).filter((s) => s !== '')) {
    for (const [re, service] of SYNCED_NAME) if (re.test(part)) return service;
  }
  return null;
}

/** For a tool answer: why a synced database folder is a problem, and what to do. Null when it is not synced. */
export function syncWarning(dbFolder: string, env: Env = process.env): string | null {
  const service = syncedBy(dbFolder, env);
  if (service === null) return null;
  return (
    `the database is in a folder ${service} syncs (${dbFolder.split(/[\\/]/).slice(-2).join('/')}). A sync service can copy the ` +
    'database while it is being written, which can damage it, and it puts every stored transaction in the cloud. Tell the ' +
    'user: a data folder outside it, or a blank data folder setting (the database then goes in a local folder and ' +
    'statements in Documents), avoids both.'
  );
}
