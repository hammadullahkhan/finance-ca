/**
 * The docs describe the tools the server actually registers: doc 02 has a
 * section per tool that names each of its input parameters, and the README
 * tools table lists exactly the registered tools.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALL_TOOLS } from '../src/server/tools/index.js';

const ROOT = join(import.meta.dirname, '..');
const doc02 = readFileSync(join(ROOT, 'docs', '02-mcp-tools.md'), 'utf8');
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
const names = ALL_TOOLS.map((t) => t.name).sort();

/** Doc 02 sections keyed by tool name: from a "### `name`" heading to the next heading of level 2 or 3. */
function sections(): Map<string, string> {
  const out = new Map<string, string>();
  const re = /^### `([a-z_]+)`[^\n]*\n([\s\S]*?)(?=^#{2,3} |(?![\s\S]))/gm;
  for (const m of doc02.matchAll(re)) out.set(m[1] ?? '', m[2] ?? '');
  return out;
}

describe('docs match the registered tools', () => {
  it('doc 02 has one section per registered tool, and no others', () => {
    expect([...sections().keys()].sort()).toEqual(names);
  });

  it('the README tools table lists exactly the registered tools', () => {
    const table = readme.slice(readme.indexOf('## Tools'), readme.indexOf('## ', readme.indexOf('## Tools') + 3));
    const listed = [...table.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]).sort();
    expect(listed).toEqual(names);
  });

  it("every input parameter is named in its tool's doc 02 section", () => {
    const docs = sections();
    const missing: string[] = [];
    for (const t of ALL_TOOLS) {
      const text = docs.get(t.name) ?? '';
      for (const param of Object.keys(t.inputSchema)) if (!text.includes(param)) missing.push(`${t.name}.${param}`);
    }
    expect(missing).toEqual([]);
  });
});
