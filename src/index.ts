#!/usr/bin/env node
/**
 * MCP server entrypoint. stdio only: this process opens no socket and makes
 * no network request (CLAUDE.md rule 5).
 *
 * When it cannot start for a reason the user can fix, a client's session is still
 * answered: see start-problem.ts.
 *
 * Usage: finance-ca [--home <dir>] | --help | --version
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from './app.js';
import { parseCli, USAGE } from './cli.js';
import type { AppContext } from './server/context.js';
import { createServer, SERVER_VERSION } from './server/register.js';
import { startProblem } from './server/start-problem.js';
import { storageErrorMessage } from './store/db.js';
import { defaultFilesFolder, defaultHome } from './default-folders.js';
import { logError } from './log.js';

async function main(): Promise<void> {
  const action = parseCli(process.argv.slice(2), process.env, process.cwd());
  // Help and version go to stdout: these runs are not MCP sessions.
  if (action.kind === 'help') return void console.log(USAGE);
  if (action.kind === 'version') return void console.log(SERVER_VERSION);
  if (action.kind === 'error') {
    console.error(`finance-ca: ${action.message}\n\n${USAGE}`);
    process.exit(2);
  }
  const start = (): AppContext => {
    const ctx = action.home === null ? createApp(defaultHome(), { filesDir: defaultFilesFolder() }) : createApp(action.home);
    process.exitCode = 0;
    const files = ctx.config.filesDir === ctx.config.home ? '' : `, files: ${ctx.config.filesDir}`;
    const inbox = ctx.config.pathsBase === ctx.config.filesDir ? '' : `, inbox: ${ctx.config.inboxDir}`;
    console.error(`finance-ca ready (home: ${ctx.config.home}${files}${inbox})`);
    if (ctx.config.storageWarning !== null) console.error(`finance-ca: warning: ${ctx.config.storageWarning}`);
    return ctx;
  };
  let app: AppContext | typeof start;
  try {
    app = start();
  } catch (err) {
    // In a terminal nobody is waiting for an answer: print the problem and stop.
    if ((startProblem(err) ?? storageErrorMessage(err)) === null || process.stdin.isTTY) throw err;
    reportStartFailure(err);
    process.exitCode = 1;
    app = start;
  }
  await createServer(app).connect(new StdioServerTransport());
}

/** A settings problem is the user's to fix: say what it is, without a stack trace. */
function reportStartFailure(err: unknown): void {
  if (err instanceof Error && startProblem(err) !== null) console.error(`finance-ca: ${err.message}`);
  else logError('finance-ca', err);
}

main().catch((err: unknown) => {
  reportStartFailure(err);
  process.exit(1);
});
