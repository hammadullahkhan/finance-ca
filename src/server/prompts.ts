/**
 * The plugin's skills (plugin/skills/<name>/SKILL.md) served as MCP prompts, so a client without the plugin, such as
 * Claude Desktop with the extension, offers the same workflows (in its + menu). One source: the build copies the
 * skill files to dist/skills; run from source, they are read from plugin/skills.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

export interface Skill {
  name: string;
  title: string;
  description: string;
  body: string;
  /** What the skill takes in place of $ARGUMENTS, or null when it takes nothing. */
  takes: string | null;
}

/**
 * What each skill's details box takes. Kept here, not in the skills: claude.ai refuses frontmatter keys other than
 * name and description (test/plugin.test.ts).
 */
const TAKES: Readonly<Record<string, string>> = {
  'monthly-review': 'month as YYYY-MM',
  'mortgage-check': 'scenario in plain words',
  'records-check': 'YYYY, or YYYY-MM to YYYY-MM',
  'registered-room': 'tax year as YYYY',
  'tax-season': 'tax year as YYYY',
  'year-review': 'year as YYYY',
};

const SKILL_DIRS = [new URL('../skills/', import.meta.url), new URL('../../plugin/skills/', import.meta.url)].map((u) => fileURLToPath(u));

/** Reads every SKILL.md under the first folder that exists; a file without name and description is skipped. */
export function loadSkills(dirs: readonly string[] = SKILL_DIRS): Skill[] {
  const dir = dirs.find((d) => existsSync(d));
  if (dir === undefined) return [];
  const skills: Skill[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name, 'SKILL.md');
    if (!entry.isDirectory() || !existsSync(file)) continue;
    const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
    const name = /^name: (.+)$/m.exec(m?.[1] ?? '')?.[1]?.trim();
    const description = /^description: (.+)$/m.exec(m?.[1] ?? '')?.[1]?.trim();
    if (m === null || name === undefined || description === undefined) continue;
    const body = (m[2] ?? '').trim();
    const takes = body.includes('$ARGUMENTS') ? (TAKES[name] ?? 'details in plain words') : null;
    skills.push({ name, title: /^# (.+)$/m.exec(body)?.[1]?.trim() ?? name, description, body, takes });
  }
  return skills.sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The skill's text as one user message; `$ARGUMENTS` becomes what the user gave, or says nothing was. */
export function promptText(skill: Skill, details: string | undefined): string {
  const given = details?.trim() ?? '';
  return skill.body.replaceAll('$ARGUMENTS', given === '' ? '(none given)' : given);
}

/** Set to "off" by the Claude Code plugin, which brings the same workflows as skills: one list, not two. */
export const PROMPTS_ENV = 'CANADIAN_FINANCE_PROMPTS';

export function registerPrompts(server: McpServer, skills: readonly Skill[] = loadSkills(), env: Readonly<Record<string, string | undefined>> = process.env): void {
  if (env[PROMPTS_ENV]?.trim().toLowerCase() === 'off') return;
  for (const skill of skills) {
    server.registerPrompt(
      skill.name,
      {
        title: skill.title,
        description: skill.description,
        // Only a skill that uses $ARGUMENTS gets the box, described by its own argument-hint.
        ...(skill.takes === null ? {} : { argsSchema: { details: z.string().max(200).optional().describe(`Optional: ${skill.takes}.`) } }), // not-a-figure: characters
      },
      ({ details }) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text: promptText(skill, details) } }] }),
    );
  }
}
