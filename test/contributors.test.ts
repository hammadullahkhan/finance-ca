/**
 * Contributors are credited in two places: CONTRIBUTORS.md and the project page. A pull request that adds a person to
 * one must add them to the other, in the same order.
 */
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const LOGIN = /https:\/\/github\.com\/([A-Za-z0-9-]+)\b/;

it('CONTRIBUTORS.md and the page list the same people, in the same order', () => {
  const file = readFileSync('CONTRIBUTORS.md', 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('- ['))
    .map((l) => LOGIN.exec(l)?.[1]);
  const page = readFileSync('docs/index.html', 'utf8');
  const list = /<ul class="people">([\s\S]*?)<\/ul>/.exec(page)?.[1] ?? '';
  const shown = list
    .split('<li>')
    .slice(1)
    .map((li) => LOGIN.exec(li)?.[1]);
  expect(file.length).toBeGreaterThan(0);
  expect(shown).toEqual(file);
});
