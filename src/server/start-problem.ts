/**
 * Why the server cannot open the user's data, when it is something the user
 * can put right: a mistake in settings.json, a data folder it cannot write to,
 * a damaged database, a database a newer version has upgraded.
 *
 * A server that exits on one of these shows up in the client as
 * "disconnected", with the reason in a log file few people open. So the
 * session stays up, every call answers with the reason, and each call tries
 * again: once the file is put right, the next question works without a restart.
 */
import { homedir } from 'node:os';
import { ConfigError } from '../config.js';
import { NewerSchemaError, StorageError } from '../store/db.js';

/** The reason in plain words, or null for an error of any other kind. The home folder is shown as ~: its name is usually the user's. */
export function startProblem(err: unknown): string | null {
  if (!(err instanceof ConfigError || err instanceof NewerSchemaError || err instanceof StorageError)) return null;
  return `mcp-canadian-finance cannot use its data: ${err.message.replaceAll(homedir(), '~')}`;
}
