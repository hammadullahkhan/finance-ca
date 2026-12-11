/**
 * Regular expressions from set_category_rule come from the model, which may be
 * acting on text injected into a statement. A backtracking pattern such as
 * (a+)+$ takes exponential time (26 characters: 10 s), and a stored rule runs
 * on every ingest and recategorize, so one bad rule would hang the server on
 * every start. User patterns therefore run on V8's linear-time engine (the
 * `l` flag): matching time grows with the text, whatever the pattern.
 *
 * That engine has no case-insensitive mode, so case is folded by hand: the
 * subject is upper-cased, and so is every pattern character outside an
 * escape (`\d`, `\b`, `\s` keep their meaning; letters in classes and ranges
 * fold with the rest). The engine has no backreferences or lookaround; a
 * pattern using them is refused at set_category_rule time.
 */
import { setFlagsFromString } from 'node:v8';

setFlagsFromString('--enable-experimental-regexp-engine');

/** Whether this Node's V8 offers the linear engine (an experimental flag; checked once). */
export const LINEAR_REGEX_AVAILABLE: boolean = (() => {
  try {
    new RegExp('a', 'l');
    return true;
  } catch {
    return false;
  }
})();

/** Upper-cases every pattern character that is not escaped, so it matches an upper-cased subject. */
export function foldPattern(pattern: string): string {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] ?? '';
    if (ch === '\\') {
      out += ch + (pattern[i + 1] ?? '');
      i++;
    } else {
      out += ch.toUpperCase();
    }
  }
  return out;
}

/** A case-insensitive matcher that runs in linear time; throws SyntaxError for patterns it cannot run so. */
export function linearMatcher(pattern: string): (text: string) => boolean {
  if (!LINEAR_REGEX_AVAILABLE) throw new SyntaxError('this Node.js version has no linear-time regular expression engine; use merchant_contains instead');
  let re: RegExp;
  try {
    re = new RegExp(foldPattern(pattern), 'l');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new SyntaxError(
      /linear time/i.test(msg) ? 'patterns with backreferences or lookaround are not supported (matching must run in linear time)' : msg,
      { cause: err },
    );
  }
  return (text) => re.test(text.toUpperCase());
}
