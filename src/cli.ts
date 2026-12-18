/**
 * Command-line arguments. Strict: an unknown or mistyped flag is an error, so
 * `--hmoe ~/finance` cannot silently fall back to the default folders and
 * create a database there.
 */
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { expandHome } from './config.js';

export const USAGE = `Usage: finance-ca [--home <dir>]

An MCP server over stdio, started by an MCP client such as Claude Desktop.
It reads statements from <dir>/statements and keeps its database in <dir>/data.

  --home <dir>   Data folder. Default: $CANADIAN_FINANCE_HOME. With neither, statements
                 and exports go in Documents/finance-ca-docs and the database in a local
                 folder no sync service touches (on Windows %USERPROFILE%\\.finance-ca).
  --version, -v  Print the version and exit.
  --help, -h     Print this help and exit.

No network access at runtime.`;

/** home null: no folder chosen, so the default folders (src/default-folders.ts). */
export type CliAction = { kind: 'run'; home: string | null } | { kind: 'help' } | { kind: 'version' } | { kind: 'error'; message: string };

/** `args` are the arguments after the script (process.argv.slice(2)). */
export function parseCli(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string): CliAction {
  let values: { home?: string | undefined; help?: boolean | undefined; version?: boolean | undefined };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: { home: { type: 'string' }, help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' } },
      strict: true,
      allowPositionals: false,
    }));
  } catch (err) {
    return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
  }
  if (values.help) return { kind: 'help' };
  if (values.version) return { kind: 'version' };
  if (values.home === '') return { kind: 'error', message: '--home needs a directory' };
  const given = values.home ?? env['CANADIAN_FINANCE_HOME'] ?? '';
  // A blank setting, or a client that passes an optional folder left blank as its own placeholder
  // ("${user_config.data_folder}"), means none was chosen.
  if (given.trim() === '' || /^\$\{user_config\.[\w]+\}$/i.test(given.trim())) return { kind: 'run', home: null };
  const home = given;
  // "%USERPROFILE%\finance" or "$HOME/finance" in a client's config file reaches here as written: no shell expanded it.
  if (/^(%\w+%|\$\w+|\$\{[\w.]+\})/.test(home)) {
    return { kind: 'error', message: `the data folder ${home} starts with a variable that was not expanded; write the full path (or start it with ~ for your home folder)` };
  }
  return { kind: 'run', home: resolve(cwd, expandHome(home)) };
}
