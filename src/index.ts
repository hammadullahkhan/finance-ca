#!/usr/bin/env node
/**
 * MCP server entrypoint. stdio only: this process opens no socket and makes
 * no network request (CLAUDE.md rule 5).
 *
 * Usage: mcp-canadian-finance [--home <dir>]
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from './app.js';
import { resolveHome } from './config.js';
import { createServer } from './server/register.js';

async function main(): Promise<void> {
  const ctx = createApp(resolveHome(process.argv, process.env));
  const server = createServer(ctx);
  await server.connect(new StdioServerTransport());
  console.error(`mcp-canadian-finance ready (home: ${ctx.config.home})`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
