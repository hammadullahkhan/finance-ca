import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AppContext } from './context.js';
import { ToolError, type ToolDef } from './tool.js';
import { ALL_TOOLS } from './tools/index.js';

export const SERVER_NAME = 'mcp-canadian-finance';
export const SERVER_VERSION = '0.0.0';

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
        annotations: { readOnlyHint: !tool.writes, openWorldHint: false },
      },
      async (args: unknown) => {
        try {
          const result = await tool.handler(ctx, args as never);
          return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // Unexpected errors go to stderr (never stdout: that is the protocol channel).
          if (!(err instanceof ToolError)) console.error(`[${tool.name}]`, err);
          return { isError: true, content: [{ type: 'text' as const, text: message }] };
        }
      },
    );
  }
  return server;
}
