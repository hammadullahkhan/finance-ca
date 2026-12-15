import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigError, loadConfig } from '../src/config.js';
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
    expect(writers.sort()).toEqual(['export_transactions', 'ingest_statement', 'recategorize', 'record_income_slip', 'remove_category_rule', 'remove_income_slip', 'remove_stored_data', 'set_category_rule', 'upsert_account_facts']);
    // export_transactions writes a new file each call and changes no stored data.
    for (const t of tools) expect(t.annotations).toMatchObject({ openWorldHint: false, ...(t.annotations?.readOnlyHint || t.name === 'export_transactions' ? {} : { idempotentHint: true }) });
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

  it('a broken settings.json names the file and every problem', () => {
    const home = mkdtempSync(join(tmpdir(), 'mcf-cfg-'));
    mkdirSync(join(home, 'config'));
    const file = join(home, 'config', 'settings.json');
    writeFileSync(file, '{ "province": "ON", }');
    expect(() => loadConfig(home)).toThrow(ConfigError);
    expect(() => loadConfig(home)).toThrow(/settings\.json is not valid JSON/);
    writeFileSync(file, JSON.stringify({ province: 'On', redact_merchant: true }));
    expect(() => loadConfig(home)).toThrow(/2 problems:\n {2}- province: .*\n {2}- \(top level\): Unrecognized key: "redact_merchant"/);
    writeFileSync(file, JSON.stringify({ province: 'BC' }));
    expect(loadConfig(home).settings.province).toBe('BC');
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
