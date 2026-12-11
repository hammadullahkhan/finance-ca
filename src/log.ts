/**
 * The only way the server writes diagnostics. stderr is kept on disk by MCP
 * hosts (Claude Desktop's mcp-server-*.log), so it must hold no financial
 * data. Printing an Error object directly also prints its own properties and
 * its cause: a csv-parse error carries the offending row (`record`), card
 * number and pharmacy name included. Here only the name, a shortened and
 * masked message, and the stack frames (code locations) are written, for the
 * error and up to two causes.
 */
import { maskLongNumbers } from './ingest/mask.js';

const MAX_MESSAGE_CHARS = 300; // not-a-figure: character count

function describe(err: unknown): string {
  if (!(err instanceof Error)) return `non-error value of type ${typeof err}`;
  const msg = maskLongNumbers(err.message.length > MAX_MESSAGE_CHARS ? `${err.message.slice(0, MAX_MESSAGE_CHARS)}…` : err.message);
  const frames = (err.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l));
  return [`${err.name}: ${msg}`, ...frames].join('\n');
}

/** Writes `context: <error>` to stderr without any data the error may carry. */
export function logError(context: string, err: unknown): void {
  const parts = [describe(err)];
  let cause = err instanceof Error ? err.cause : undefined;
  for (let depth = 0; cause !== undefined && depth < 2; depth++) {
    parts.push(`caused by ${describe(cause)}`);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  console.error(`${context}: ${parts.join('\n')}`);
}
