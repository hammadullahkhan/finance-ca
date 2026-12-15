import Database from 'better-sqlite3';
import { existsSync, mkdirSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { foldText, squashText } from '../categorize/merchants.js';
import { MIGRATIONS } from './migrations.js';

export type DB = Database.Database;

const statements = new WeakMap<DB, Map<string, Database.Statement>>();

/**
 * A prepared statement, compiled once per database. For statements run per
 * row: preparing is as costly as running (profiled: half of a 60,000-row ingest).
 */
export function cachedStatement(db: DB, sql: string): Database.Statement {
  let m = statements.get(db);
  if (!m) statements.set(db, (m = new Map()));
  let s = m.get(sql);
  if (!s) m.set(sql, (s = db.prepare(sql)));
  return s;
}

/** Clock for metadata timestamps (`*_at` columns). Injected so tests are deterministic. */
export type Clock = () => string;
export const systemClock: Clock = () => new Date().toISOString();

/**
 * Opens (creating if needed) the database and brings the schema up to date.
 * `:memory:` is accepted for tests. Before migrating a database that already
 * holds data, a consistent copy is written next to it
 * (`<name>.pre-v<old version>.bak`), so a failed or unwanted upgrade can be undone.
 */
export function openDatabase(path: string): DB {
  try {
    return openOrCreate(path);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'SQLITE_NOTADB' || code === 'SQLITE_CORRUPT') {
      const name = basename(path);
      throw new DamagedDatabaseError(
        `${path} cannot be read as a database (${err instanceof Error ? err.message : String(code)}). Nothing was changed, ` +
          'and the statement files in the statements folder are untouched. To start again: rename this file (for example to ' +
          `${name}.damaged) and restart; the server creates a new database, and ingesting the statements rebuilds it. If a ` +
          `backup copy sits next to it (${name}.pre-v<N>.bak), renaming that copy to ${name} restores it instead.`,
      );
    }
    throw unopenable(path, err) ?? err;
  }
}

/** ENOENT: the folder is created when missing, so this is a drive that is not connected. */
const CANNOT_OPEN = /^(SQLITE_CANTOPEN|SQLITE_READONLY)|^(ENOENT|ENOTDIR|EACCES|EPERM|EROFS|EISDIR)$/;

/** The error for a database that cannot be opened for writing (every start writes to it), or null if `err` is something else. */
export function unopenable(path: string, err: unknown): StorageError | null {
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string' || !CANNOT_OPEN.test(code)) return null;
  return new StorageError(
    `cannot open the database at ${path} (${err instanceof Error ? err.message : code}). The data folder must be a folder this ` +
      'user can create and write files in: check --home (or CANADIAN_FINANCE_HOME) and its permissions, and those of ' +
      `${basename(path)}-wal and ${basename(path)}-shm beside the database if they are there (SQLite gives them the database file's permissions).` +
      (code === 'ENOENT' ? ' If it is on a removable or network drive, the drive is not connected.' : ''),
  );
}

/** A storage problem the user fixes (a path, a permission, a damaged file): printed without a stack trace. */
export class StorageError extends Error {
  override name = 'StorageError';
}

/** The database file exists but is not a readable SQLite database (truncated, overwritten, not a database). */
export class DamagedDatabaseError extends StorageError {
  override name = 'DamagedDatabaseError';
}

/**
 * Plain words for an SQLite failure during a tool call, or null if it is not
 * one of these. Every write runs in a transaction, so the failed change is not
 * stored. Shown to the model in place of SQLite's own terse message.
 */
export function storageErrorMessage(err: unknown): string | null {
  const code = (err as { code?: unknown }).code;
  if (typeof code !== 'string') return null;
  if (code.startsWith('SQLITE_READONLY')) {
    return 'the database file is read-only, so this change was not stored. Reading still works; writing needs write permission on the data folder and its finance.db files.';
  }
  if (code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_') || code === 'SQLITE_LOCKED') {
    return 'another process using this data folder (a second MCP client, or a backup tool) held the database for more than a few seconds, so this call did not complete and nothing partial was stored. Call again.';
  }
  if (code === 'SQLITE_FULL') return 'the disk is full, so this change was not stored. Free some space and call again.';
  if (code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB') {
    return 'the database file is damaged (SQLite reports a malformed database). Statement files are untouched; restart the server for the steps to start again or restore a backup.';
  }
  if (code.startsWith('SQLITE_IOERR')) return `the disk reported an error reading or writing the database (${code}), so this call did not complete. Nothing partial was stored.`;
  return null;
}

function openOrCreate(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('foreign_keys = ON');
  // SQLite's own UPPER() knows only A to Z, so "Vidéotron" would never match a search for it.
  db.function('fold', { deterministic: true }, (s: unknown) => (typeof s === 'string' ? foldText(s) : null));
  db.function('squash', { deterministic: true }, (s: unknown) => (typeof s === 'string' ? squashText(s) : null));
  if (path !== ':memory:') {
    try {
      enableWal(db);
    } catch (err) {
      db.close();
      throw err;
    }
  }
  try {
    const current = existingSchemaVersion(db);
    if (path !== ':memory:' && current > 0 && current < LATEST_SCHEMA_VERSION) {
      const backup = `${path}.pre-v${current}.bak`;
      // VACUUM INTO refuses to overwrite; an existing copy is from the same version, so keep it.
      // Another process starting at the same moment may write it first: that copy serves.
      if (!existsSync(backup)) {
        try {
          db.prepare('VACUUM INTO ?').run(backup);
        } catch (err) {
          if (!existsSync(backup)) throw err;
        }
      }
    }
    migrate(db);
  } catch (err) {
    db.close();
    throw err;
  }
  return db;
}

const BUSY_WAIT_MS = 5000; // not-a-figure: milliseconds, as better-sqlite3's default busy timeout

/**
 * WAL mode is stored in the database file, so only the process that creates
 * the file has to switch it on. Switching needs an exclusive lock, and SQLite
 * can answer SQLITE_BUSY at once rather than waiting out the busy timeout when
 * another process is opening the same new file (seen on Windows CI). So the
 * mode is read first, and the read or the switch is retried for up to 5 s.
 */
function enableWal(db: DB): void {
  const deadline = Date.now() + BUSY_WAIT_MS;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      if (db.pragma('journal_mode', { simple: true }) !== 'wal') db.pragma('journal_mode = WAL');
      return;
    } catch (err) {
      const busy = err instanceof Error && 'code' in err && (err.code === 'SQLITE_BUSY' || String(err.code).startsWith('SQLITE_BUSY_'));
      if (!busy || Date.now() >= deadline) throw err;
      Atomics.wait(pause, 0, 0, 25); // a synchronous 25 ms pause: opening the database is synchronous
    }
  }
}

/** The newest schema this build knows. */
export const LATEST_SCHEMA_VERSION = Math.max(...MIGRATIONS.map((m) => m.version));

export class NewerSchemaError extends Error {
  override name = 'NewerSchemaError';
}

/** schema_version of a database that may not have schema_meta yet (0 = new). */
function existingSchemaVersion(db: DB): number {
  const t = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_meta'`).get();
  return t ? schemaVersion(db) : 0;
}

/**
 * Before each tool call: has another copy of the server upgraded this database since it was opened here? A client can
 * run two copies (an extension and a settings-file entry), and one opened earlier would go on reading and writing a
 * layout it does not know, with answers that look right.
 */
export function assertKnownSchema(db: DB): void {
  if (schemaVersion(db) <= LATEST_SCHEMA_VERSION) return;
  throw new NewerSchemaError(
    'a newer version of mcp-canadian-finance has upgraded the database since this copy of the server started, so this ' +
      'older copy no longer reads or changes it. Nothing was lost. Another copy connected to this client may be the newer ' +
      'one: its tools have the same names and still work. This copy goes away when the MCP client is fully quit and opened ' +
      'again, if its entry has been removed or updated.',
  );
}

export function schemaVersion(db: DB): number {
  const row = db.prepare(`SELECT value FROM schema_meta WHERE key = 'schema_version'`).get() as
    | { value: string }
    | undefined;
  return row ? Number(row.value) : 0;
}

export function migrate(db: DB): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`);
  const current = schemaVersion(db);
  if (current > LATEST_SCHEMA_VERSION) {
    // An older build must not write to a schema it does not know (columns it would ignore, constraints it would break).
    throw new NewerSchemaError(
      `the database is at schema version ${current}, but this version of mcp-canadian-finance knows only up to ${LATEST_SCHEMA_VERSION}; ` +
        'it was opened by a newer version. Upgrade mcp-canadian-finance, or remove this copy if the MCP client also runs the newer one; the database was not changed.',
    );
  }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    // A table rebuild must run with foreign keys off (the pragma is a no-op inside a transaction),
    // then prove nothing dangles before switching them back on.
    if (m.rebuildsTables) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        // Under the write lock: another process may have applied this migration since `current` was read.
        if (schemaVersion(db) >= m.version) return;
        if (m.sql) db.exec(m.sql);
        m.run?.(db);
        if (m.rebuildsTables) {
          const broken = db.pragma('foreign_key_check') as unknown[];
          if (broken.length > 0) throw new Error(`migration ${m.version} left ${broken.length} dangling foreign keys`);
        }
        db.prepare(
          `INSERT INTO schema_meta (key, value) VALUES ('schema_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        ).run(String(m.version));
      }).immediate();
    } finally {
      if (m.rebuildsTables) db.pragma('foreign_keys = ON');
    }
  }
}
