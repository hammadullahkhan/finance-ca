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
/** True when `rel` (from path.relative) names something strictly inside its base. */
const isInside = (rel: string): boolean => rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);

export function resolveStatementPath(input: string, home: string, statementsDir: string): { abs: string; display: string } {
  const candidate = isAbsolute(input) ? input : resolve(home, input);
  if (!existsSync(statementsDir)) throw new PathError(`the statements folder (${relative(home, statementsDir).split(sep).join('/')}) does not exist in the data folder; the server log line "ready" shows which folder that is`);
  // A missing file outside the directory gets the same answer as an existing one,
  // so the error cannot be used to learn whether some other file exists.
  const folder = relative(home, statementsDir).split(sep).join('/');
  const outside = new PathError(
    `path is outside the statements directory: ${input}. Only files in ${folder === '' || folder.startsWith('..') ? 'that folder' : `${folder}/`} are read: list_pending_statements gives their paths, and a file elsewhere must be copied there first`,
  );
  if (!existsSync(candidate)) {
    const lexical = [resolve(statementsDir), realpathSync(statementsDir)].some((root) => isInside(relative(root, resolve(candidate))));
    throw lexical ? new PathError(`file not found: ${input}`) : outside;
  }

  const real = realpathSync(candidate);
  const root = realpathSync(statementsDir);
  const rel = relative(root, real);
  if (!isInside(rel)) throw outside;
  if (!statSync(real).isFile()) throw new PathError(`not a file: ${input}`);
  // Display path relative to home, with forward slashes, for stable output.
  return { abs: real, display: relative(realpathSync(home), real).split(sep).join('/') };
}
