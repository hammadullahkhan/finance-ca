/**
 * Is the program on disk still the one running? An MCP client keeps its
 * servers alive while it runs, often after its window is closed, so an update
 * or a rebuild is not used until the client is fully restarted. Nothing else
 * says so: the old version answers as if it were current.
 *
 * Reads two of the program's own files; no network (CLAUDE.md rule 5).
 */
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The installed version and when this module was last built. Null while the files are being replaced. */
export function programStamp(): string | null {
  try {
    // npm gives every packaged file the same date, so an upgrade shows in the version and a local build in the date.
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    return `${version}|${String(statSync(fileURLToPath(import.meta.url)).mtimeMs)}`;
  } catch {
    return null;
  }
}

export const OUTDATED_NOTICE =
  'server_notice: the program files of mcp-canadian-finance changed after this server started, so this answer came from the ' +
  'earlier version. The new version loads when the MCP client is fully restarted. Closing the window of Claude Desktop leaves it running: it has to be quit from its tray or menu bar icon, then opened again.';

/** Remembers the program as it is now; the function returned says whether it has changed since. */
export function watchProgram(stamp: () => string | null = programStamp): () => boolean {
  const started = stamp();
  return () => {
    const now = stamp();
    return started !== null && now !== null && now !== started;
  };
}
