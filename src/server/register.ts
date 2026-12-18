import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { IMAGES, type ToolImage } from './tool.js';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { INSTRUCTIONS } from './instructions.js';
import { registerPrompts } from './prompts.js';
import { OUTDATED_NOTICE, watchProgram } from './freshness.js';
import { ToolError, type ToolDef } from './tool.js';
import { ALL_TOOLS } from './tools/index.js';
import { logError } from '../log.js';
import { similarNames } from './tools/shared.js';
import { assertKnownSchema, storageErrorMessage } from '../store/db.js';
import { startProblem } from './start-problem.js';

export const SERVER_NAME = 'finance-ca';
/** From package.json, which sits two levels above both src/server/ and dist/server/ (and is always packed). */
export const SERVER_VERSION = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

/** CLAUDE.md rule 1: a tool name that implies advice is a design failure. */
export const FORBIDDEN_TOOL_NAME = /^(advise|suggest|recommend|should_i)_/;

/**
 * Checks every read tool's arguments share, before its handler runs. Without
 * them a reversed range, a mistyped account id or category name returns empty results, which
 * read exactly like "no spending" or "no transactions": a wrong answer, not an
 * error. Write tools are exempt: ingest_statement and upsert_account_facts
 * create accounts by id.
 */
const LISTED = 5; // not-a-figure: unknown ids named in the error

function checkCommonArgs(ctx: AppContext, args: unknown): void {
  if (typeof args !== 'object' || args === null) return;
  const a = args as Record<string, unknown>;
  if (typeof a['from'] === 'string' && typeof a['to'] === 'string' && a['from'] > a['to']) {
    throw new ToolError(`from (${a['from']}) is after to (${a['to']})`);
  }
  const ids = [...(Array.isArray(a['account_ids']) ? a['account_ids'] : []), ...(typeof a['account_id'] === 'string' ? [a['account_id']] : [])].filter(
    (x): x is string => typeof x === 'string',
  );
  checkCategories(ctx, Array.isArray(a['categories']) ? a['categories'].filter((x): x is string => typeof x === 'string') : []);
  if (ids.length === 0) return;
  const known = new Set((ctx.db.prepare('SELECT account_id FROM accounts ORDER BY account_id').pluck().all() as string[]));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length > 0) {
    const shown = unknown.slice(0, LISTED).map((u) => JSON.stringify(u)).join(', ') + (unknown.length > LISTED ? `, and ${String(unknown.length - LISTED)} more` : '');
    throw new ToolError(`unknown account_id ${shown}; stored accounts: ${known.size > 0 ? [...known].join(', ') : 'none'} (list_accounts)`);
  }
}

/** A likely intended name: same letters, one inside the other, or a shared start ("grocery" / "groceries"). */
function checkCategories(ctx: AppContext, names: readonly string[]): void {
  if (names.length === 0) return;
  const stored = ctx.db.prepare('SELECT name FROM categories ORDER BY name').pluck().all() as string[];
  const known = new Set(stored);
  const unknown = names.filter((n) => !known.has(n));
  if (unknown.length === 0) return;
  const parts = unknown.slice(0, LISTED).map((u) => {
    const near = similarNames(stored, u);
    return JSON.stringify(u) + (near.length > 0 ? ` (did you mean ${near.map((n) => JSON.stringify(n)).join(' or ')}?)` : '');
  });
  throw new ToolError(`unknown category ${parts.join(', ')}${unknown.length > LISTED ? `, and ${String(unknown.length - LISTED)} more` : ''}; list_categories shows the names`);
}

/**
 * `app` is the opened app, or a function that opens it: that one is tried on each call until it works (see
 * start-problem.ts), and each failure is the answer to the call.
 */
export function createServer(app: AppContext | (() => AppContext), tools: readonly ToolDef[] = ALL_TOOLS, outdated: () => boolean = watchProgram()): McpServer {
  let opened = typeof app === 'function' ? null : app;
  const context = (): AppContext => {
    if (typeof app === 'function') opened ??= app();
    const ctx = opened as AppContext;
    assertKnownSchema(ctx.db);
    return ctx;
  };
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { instructions: INSTRUCTIONS });
  // A second text item, so the JSON of the answer itself stays as documented.
  const notice = (): { type: 'text'; text: string }[] => (outdated() ? [{ type: 'text' as const, text: OUTDATED_NOTICE }] : []);

  for (const tool of tools) {
    if (FORBIDDEN_TOOL_NAME.test(tool.name)) {
      throw new Error(`tool name ${tool.name} implies advice; the server reports, the model reasons`);
    }
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        // Strict: an argument the tool does not take ("from" to get_uncategorized) is an error, not silently
        // dropped, or the model would read an unfiltered answer as filtered. The listed schema says so too.
        inputSchema: z.object(tool.inputSchema).strict(),
        // Every write tool is idempotent (re-ingest is a no-op; rules, categories and facts are upserts) and may
        // overwrite or delete stored data, so destructiveHint keeps its MCP default of true for them.
        annotations: tool.writes
          ? { readOnlyHint: false, idempotentHint: true, openWorldHint: false }
          : tool.writesFile
            ? { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
            : { readOnlyHint: true, openWorldHint: false },
      },
      async (args: unknown) => {
        try {
          const ctx = context();
          if (!tool.writes) checkCommonArgs(ctx, args);
          const result = await tool.handler(ctx, args as never);
          // Compact JSON: the reader is a model, and indentation cost ~26% more context per response for nothing.
          const images = typeof result === 'object' && result !== null ? ((result as { [IMAGES]?: ToolImage[] })[IMAGES] ?? []) : [];
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(result) }, ...images.map((i) => ({ type: 'image' as const, data: i.data, mimeType: i.mimeType })), ...notice()],
          };
        } catch (err) {
          const known = startProblem(err);
          const message = known ?? storageErrorMessage(err) ?? (err instanceof Error ? err.message : String(err));
          // Unexpected errors go to stderr (never stdout: that is the protocol channel).
          if (!(err instanceof ToolError) && known === null) logError(`[${tool.name}]`, err);
          return { isError: true, content: [{ type: 'text' as const, text: message }, ...notice()] };
        }
      },
    );
  }
  registerPrompts(server);
  return server;
}
