import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export class PathError extends Error {
  override name = 'PathError';
}

/**
 * Resolves a user-supplied path and proves it is inside the statements
 * directory (doc 06 §4): resolved against home, then realpath'd so `..` and
 * symlinks pointing outside are rejected.
 */
export function resolveStatementPath(input: string, home: string, statementsDir: string): { abs: string; display: string } {
  const candidate = isAbsolute(input) ? input : resolve(home, input);
  if (!existsSync(candidate)) throw new PathError(`file not found: ${input}`);
  if (!existsSync(statementsDir)) throw new PathError(`statements directory does not exist: ${statementsDir}`);

  const real = realpathSync(candidate);
  const root = realpathSync(statementsDir);
  const rel = relative(root, real);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new PathError(`path is outside the statements directory: ${input}`);
  }
  if (!statSync(real).isFile()) throw new PathError(`not a file: ${input}`);
  // Display path relative to home, with forward slashes, for stable output.
  return { abs: real, display: relative(realpathSync(home), real).split(sep).join('/') };
}
