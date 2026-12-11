import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { readFileSync } from 'node:fs';
import type { AppContext } from './context.js';
import { ToolError, type ToolDef } from './tool.js';
import { ALL_TOOLS } from './tools/index.js';
import { logError } from '../log.js';

export const SERVER_NAME = 'mcp-canadian-finance';
/** From package.json, which sits two levels above both src/server/ and dist/server/ (and is always packed). */
export const SERVER_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** CLAUDE.md rule 1: a tool name that implies advice is a design failure. */
export const FORBIDDEN_TOOL_NAME = /^(advise|suggest|recommend|should_i)_/;

export function createServer(ctx: AppContext, tools: readonly ToolDef[] = ALL_TOOLS): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  for (const tool of tools) {
    if (FORBIDDEN_TOOL_NAME.test(tool.name)) {
      throw new Error(`tool name ${tool.name} implies advice; the server reports, the model reasons`);
    }
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.inputSchema,
        // Every write tool is idempotent (re-ingest is a no-op; rules, categories and facts are upserts) and may
        // overwrite or delete stored data, so destructiveHint keeps its MCP default of true for them.
        annotations: tool.writes ? { readOnlyHint: false, idempotentHint: true, openWorldHint: false } : { readOnlyHint: true, openWorldHint: false },
      },
      async (args: unknown) => {
        try {
          const result = await tool.handler(ctx, args as never);
          // Compact JSON: the reader is a model, and indentation cost ~26% more context per response for nothing.
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Unexpected errors go to stderr (never stdout: that is the protocol channel).
          if (!(err instanceof ToolError)) logError(`[${tool.name}]`, err);
          return { isError: true, content: [{ type: 'text' as const, text: message }] };
        }
      },
    );
  }
  return server;
}
