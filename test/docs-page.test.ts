/**
 * The project page (docs/index.html) lists every tool by name, grouped, and marks those that write.
 * These checks keep that list in step with the server: a tool added, renamed or removed fails here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const page = readFileSync(join(import.meta.dirname, '..', 'docs', 'index.html'), 'utf8');
const section = page.slice(page.indexOf('id="mcp"'), page.indexOf('id="kit"'));

describe('the project page’s tool list', () => {
  it('names every tool the server has, once, and no other', async () => {
    const { tools } = await (await createHarness()).client.listTools();
    const listed = [...section.matchAll(/<li><code>([a-z_]+)/g)].map((m) => m[1]);
    expect([...listed].sort()).toEqual(tools.map((t) => t.name).sort());
    expect(section).toContain(`The ${String(tools.length)} tools`);
  });

  it('marks as writing exactly the tools that are not read-only', async () => {
    const { tools } = await (await createHarness()).client.listTools();
    const marked = [...section.matchAll(/<li><code>([a-z_]+)<span class="w">writes<\/span>/g)].map((m) => m[1]);
    const writers = tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect([...marked].sort()).toEqual(writers.sort());
    expect(section).toContain(`${String(tools.length - writers.length)} tools only read. The ${String(writers.length)} marked below`);
  });
});
