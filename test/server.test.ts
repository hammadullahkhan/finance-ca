import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FORBIDDEN_TOOL_NAME } from '../src/server/register.js';
import { ALL_TOOLS } from '../src/server/tools/index.js';
import { createHarness } from './helpers/harness.js';

describe('MCP server', () => {
  it('lists its tools to a client', async () => {
    const h = await createHarness();
    const { tools } = await h.client.listTools();
    expect(tools.map((t) => t.name)).toEqual(ALL_TOOLS.map((t) => t.name));
  });

  it('reports the package version and read/write hints', async () => {
    const h = await createHarness();
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string };
    expect(h.client.getServerVersion()).toMatchObject({ name: 'mcp-canadian-finance', version: pkg.version });
    const { tools } = await h.client.listTools();
    const writers = tools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name);
    expect(writers.sort()).toEqual(['ingest_statement', 'recategorize', 'set_category_rule', 'upsert_account_facts']);
    for (const t of tools) expect(t.annotations).toMatchObject({ openWorldHint: false, ...(t.annotations?.readOnlyHint ? {} : { idempotentHint: true }) });
  });

  it('returns compact JSON (no indentation spent on the model context)', async () => {
    const h = await createHarness();
    const res = await h.client.callTool({ name: 'list_categories', arguments: {} });
    const text = (res.content as { text: string }[])[0]?.text ?? '';
    expect(text).toBe(JSON.stringify(JSON.parse(text)));
  });

  it('answers list_categories', async () => {
    const h = await createHarness();
    const res = (await h.call('list_categories')) as { categories: { name: string; children: { name: string }[] }[] };
    const health = res.categories.find((c) => c.name === 'Health');
    expect(health?.children.map((c) => c.name)).toEqual(['Pharmacy', 'Dental', 'Vision', 'Practitioners']);
  });

  it('rejects unknown sensitive_categories in settings', async () => {
    await expect(createHarness({ sensitive_categories: ['NotACategory'] })).rejects.toThrow(/NotACategory/);
  });
});

describe('tool naming discipline (CLAUDE.md rule 1)', () => {
  it.each(ALL_TOOLS.map((t) => [t.name]))('%s is snake_case and not advice', (name) => {
    expect(name).toMatch(/^[a-z]+(_[a-z]+)*$/); // verb_noun, or a bare verb such as doc 02's `recategorize`
    expect(name).not.toMatch(FORBIDDEN_TOOL_NAME);
  });

  it('no tool description tells the user what to do', () => {
    for (const t of ALL_TOOLS) {
      expect(t.description).not.toMatch(/\byou should\b|\bwe recommend\b|\bconsider\b/i);
    }
  });
});
