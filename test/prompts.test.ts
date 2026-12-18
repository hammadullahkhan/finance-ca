/**
 * The plugin's skills as MCP prompts (src/server/prompts.ts): a client without the plugin, such as Claude Desktop
 * with the extension, gets the same workflows. One prompt per skill folder, its text the skill's, with the
 * user's details in place of $ARGUMENTS.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSkills, PROMPTS_ENV, registerPrompts } from '../src/server/prompts.js';
import { createHarness } from './helpers/harness.js';

const SKILLS = readdirSync(join(import.meta.dirname, '..', 'plugin', 'skills')).sort();

describe('skills as prompts', () => {
  it('lists one prompt per skill, with its description and an optional details argument', async () => {
    const h = await createHarness();
    const { prompts } = await h.client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(SKILLS);
    const monthly = prompts.find((p) => p.name === 'monthly-review');
    expect(monthly).toMatchObject({ title: 'Monthly review', description: expect.stringMatching(/^Review one month/) });
    expect(monthly?.arguments).toEqual([expect.objectContaining({ name: 'details', required: false })]);
  });

  it("returns the skill's steps, with the details given in place of $ARGUMENTS", async () => {
    const h = await createHarness();
    const r = await h.client.getPrompt({ name: 'monthly-review', arguments: { details: '2026-11' } });
    const text = (r.messages[0]?.content as { text: string }).text;
    expect(r.messages[0]?.role).toBe('user');
    expect(text).toContain('`get_cash_flow`');
    expect(text).toContain('(`2026-11`, as YYYY-MM)');
    expect(text).not.toContain('$ARGUMENTS');
    expect(text).not.toMatch(/^---/); // no frontmatter
    const none = await h.client.getPrompt({ name: 'year-review', arguments: {} });
    expect((none.messages[0]?.content as { text: string }).text).toContain('(none given)');
  });

  it('offers none when the Claude Code plugin, which has them as skills, turns them off', async () => {
    const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
    const server = new McpServer({ name: 't', version: '0' });
    const seen: string[] = [];
    const spy = server.registerPrompt.bind(server);
    server.registerPrompt = ((name: string, ...rest: Parameters<typeof spy> extends [string, ...infer R] ? R : never) => {
      seen.push(name);
      return spy(name, ...rest);
    }) as typeof server.registerPrompt;
    registerPrompts(server, loadSkills(), { [PROMPTS_ENV]: 'off' });
    expect(seen).toEqual([]);
    registerPrompts(server, loadSkills(), {});
    expect(seen).toHaveLength(SKILLS.length);
  });

  it('reads nothing when no skills folder exists, rather than failing to start', () => {
    expect(loadSkills([join(import.meta.dirname, 'no-such-folder')])).toEqual([]);
  });
});
