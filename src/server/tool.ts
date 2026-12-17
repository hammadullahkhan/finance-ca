import type { z } from 'zod';
import type { AppContext } from './context.js';

/**
 * One MCP tool. Handlers return plain data (facts, never advice — CLAUDE.md
 * rule 1); register.ts serializes it.
 */
export interface ToolDef<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  description: string;
  inputSchema: Shape;
  /** True for the writer tools (doc 02 Conventions). */
  writes?: boolean;
  /** Writes a new file and changes no stored data: neither read-only nor idempotent, and never destructive. */
  writesFile?: boolean;
  handler: (ctx: AppContext, args: z.infer<z.ZodObject<Shape>>) => unknown;
}

/** Identity helper that keeps the handler's `args` typed from the schema. */
export function defineTool<Shape extends z.ZodRawShape>(def: ToolDef<Shape>): ToolDef<Shape> {
  return def;
}

/** Key under which a result carries pictures for the model to view; JSON.stringify skips symbol keys. */
export const IMAGES = Symbol('images');
export interface ToolImage {
  data: string;
  mimeType: string;
}

/** An error the model should see as a tool error (bad input, path outside the statements dir…). */
export class ToolError extends Error {
  override name = 'ToolError';
}
