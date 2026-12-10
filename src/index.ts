#!/usr/bin/env node
/**
 * MCP server entrypoint. stdio only: this process opens no socket and makes
 * no network request (CLAUDE.md rule 5).
 *
 * Usage: mcp-canadian-finance [--home <dir>] | --help | --version
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from './app.js';
import { parseCli, USAGE } from './cli.js';
import { createServer, SERVER_VERSION } from './server/register.js';

async function main(): Promise<void> {
  const action = parseCli(process.argv.slice(2), process.env, process.cwd());
  // Help and version go to stdout: these runs are not MCP sessions.
  if (action.kind === 'help') return void console.log(USAGE);
  if (action.kind === 'version') return void console.log(SERVER_VERSION);
  if (action.kind === 'error') {
    console.error(`mcp-canadian-finance: ${action.message}\n\n${USAGE}`);
    process.exit(2);
  }
  const ctx = createApp(action.home);
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  console.error(`mcp-canadian-finance ready (home: ${ctx.config.home})`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
