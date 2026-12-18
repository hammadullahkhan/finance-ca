/**
 * The file a figure was read from (a T4 photo, a receipt): recorded once the figure is stored, so the file stops
 * showing as waiting in the inbox. Only its content hash and its path (last 4 digits of any long number) are kept.
 */
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { recordDocumentFile } from '../../facts/documents.js';
import { maskLongNumbers } from '../../ingest/mask.js';
import { sha256 } from '../../ingest/natural-key.js';
import { PathError, resolveStatementPath } from '../../ingest/paths.js';
import type { AppContext } from '../context.js';
import { ToolError } from '../tool.js';

export const sourceFileInput = z
  .string()
  .min(1)
  .max(4096) // not-a-figure: path length
  .optional()
  .describe('The inbox file the figures were read from (a picture or PDF): recorded, so it stops showing as waiting.');

/** Checks the file can be read, before anything is stored; returns its hash and shown path. */
export function readSourceFile(ctx: AppContext, path: string): { hash: string; shown: string } {
  try {
    const { abs, display } = resolveStatementPath(path, ctx.config.pathsBase, ctx.config.statementsDir);
    return { hash: sha256(readFileSync(abs)), shown: maskLongNumbers(display) };
  } catch (err) {
    if (err instanceof PathError) throw new ToolError(err.message);
    throw new ToolError(`source_file ${path} could not be read: nothing was stored`);
  }
}

export function markFileStored(ctx: AppContext, file: { hash: string; shown: string }, storedAs: string): void {
  recordDocumentFile(ctx.db, file.hash, storedAs, file.shown, ctx.clock());
}
