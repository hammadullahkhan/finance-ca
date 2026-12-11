/**
 * set_category_rule patterns come from the model and are stored, so a
 * catastrophic-backtracking pattern must not be able to hang the server.
 */
import { describe, expect, it } from 'vitest';
import { foldPattern, linearMatcher, LINEAR_REGEX_AVAILABLE } from '../src/categorize/safe-regex.js';
import { createHarness } from './helpers/harness.js';

describe('linear-time user patterns', () => {
  it('this Node offers the linear engine (CI checks every supported version)', () => {
    expect(LINEAR_REGEX_AVAILABLE).toBe(true);
  });

  it('folds case outside escapes only', () => {
    expect(foldPattern('\\bnetflix\\d+[a-c]')).toBe('\\bNETFLIX\\d+[A-C]');
    expect(foldPattern('caf\\u00e9')).toBe('CAF\\u00E9'); // the escape letter stays; hex digits fold harmlessly
  });

  it('matches case-insensitively, with escapes intact', () => {
    expect(linearMatcher('netflix')('Netflix.com')).toBe(true);
    expect(linearMatcher('^td visa')('TD VISA PAYMENT')).toBe(true);
    expect(linearMatcher('\\bshell\\s+#?\\d+')('Shell #1234 Toronto')).toBe(true);
    expect(linearMatcher('\\bshell\\s+#?\\d+')('SHELLFISH MARKET')).toBe(false);
    expect(linearMatcher('[a-c]x')('BX')).toBe(true);
  });

  it('refuses what cannot run in linear time, with a plain reason', () => {
    expect(() => linearMatcher('(A)\\1')).toThrow(/backreferences or lookaround/);
    expect(() => linearMatcher('(?=A)B')).toThrow(/backreferences or lookaround/);
  });

  it('a pathological rule is accepted but cannot hang ingest or recategorize', async () => {
    const h = await createHarness();
    const text = `11/01/2026,${'A'.repeat(150)}B,1.00,,99.00\n11/02/2026,${'A'.repeat(150)},1.00,,98.00\n`;
    await h.call('ingest_statement', { path: h.putStatement('td-chequing.csv', text), bank: 'TD', format: 'chequing_csv' });
    const t0 = performance.now();
    // Exponential on a backtracking engine (26 characters already take seconds).
    await h.call('set_category_rule', { match_type: 'description_regex', pattern: '^(a+)+$', category: 'Shopping' });
    await h.call('recategorize', {});
    expect(performance.now() - t0).toBeLessThan(2000);
    const rows = (await h.call('query_transactions', {})) as { transactions: { raw_description: string; category: string | null }[] };
    expect(rows.transactions.filter((t) => t.category === 'Shopping').map((t) => t.raw_description.length)).toEqual([150]);
  });

  it('set_category_rule refuses a backreference with a plain message', async () => {
    const h = await createHarness();
    expect(await h.callError('set_category_rule', { match_type: 'description_regex', pattern: '(PAY)\\1', category: 'Shopping' })).toMatch(
      /backreferences or lookaround/,
    );
  });
});
