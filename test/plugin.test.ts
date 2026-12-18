/**
 * The Claude Code plugin (plugin/) and its marketplace entry (.claude-plugin/marketplace.json) are hand-written
 * files beside the server: these checks keep them in step with it. Every tool a skill names must exist, the plugin
 * asks for the same settings as the extension and passes them the same way, and its version is the server's, which
 * is the version its launcher installs. The launcher itself runs end to end in test/e2e/package.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

const ROOT = join(import.meta.dirname, '..');
const PLUGIN = join(ROOT, 'plugin');
const json = (p: string): Record<string, unknown> => JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
const pkg = json(join(ROOT, 'package.json')) as { name: string; version: string };
const manifest = json(join(PLUGIN, '.claude-plugin', 'plugin.json')) as { name: string; version: string; userConfig: Record<string, { type: string; required?: boolean }> };
const SKILLS = readdirSync(join(PLUGIN, 'skills'));
const skill = (name: string): string => readFileSync(join(PLUGIN, 'skills', name, 'SKILL.md'), 'utf8');

/** Words in backticks shaped like a tool name: a verb, an underscore, more. */
const TOOL_SHAPED = /`((?:get|list|ingest|set|query|find|record|remove|upsert|estimate|export|project)_[a-z_]+|recategorize)`/g;

describe('plugin manifest and marketplace', () => {
  it('is named and versioned as the package, which is what the launcher installs', () => {
    expect(manifest.name).toBe(pkg.name);
    expect(manifest.version).toBe(pkg.version);
    const market = json(join(ROOT, '.claude-plugin', 'marketplace.json')) as { name: string; plugins: { name: string; source: string }[] };
    expect(market.plugins).toEqual([expect.objectContaining({ name: manifest.name, source: './plugin' })]);
    expect(existsSync(join(ROOT, 'plugin', '.claude-plugin', 'plugin.json'))).toBe(true);
  });

  it('asks for the settings the extension asks for, and passes them to the server the same way', () => {
    const build = readFileSync(join(ROOT, 'scripts', 'build-extension.mjs'), 'utf8');
    const extensionEnv = /^\s*env: (\{.*\}),?$/m.exec(build)?.[1] ?? '';
    const mcp = json(join(PLUGIN, '.mcp.json')) as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> };
    const server = mcp.mcpServers[pkg.name];
    expect(server?.command).toBe('node');
    expect(server?.args).toEqual(['${CLAUDE_PLUGIN_ROOT}/server/launch.mjs']);
    // The plugin brings the workflows as skills, so it turns the server's copies (prompts) off; the extension keeps them.
    const { CANADIAN_FINANCE_PROMPTS: prompts, ...shared } = server?.env ?? {};
    expect(prompts).toBe('off');
    expect(extensionEnv).not.toContain('CANADIAN_FINANCE_PROMPTS');
    for (const [k, v] of Object.entries(shared)) expect(extensionEnv, k).toContain(`${k}: '${v}'`);
    expect(Object.keys(manifest.userConfig).sort()).toEqual(['data_folder', 'inbox_folder', 'province']);
    for (const k of ['data_folder', 'inbox_folder']) expect(manifest.userConfig[k], k).toMatchObject({ type: 'directory', required: false });
  });
});

describe('plugin skills', () => {
  it('each has portable frontmatter: its folder name and a description', () => {
    expect(SKILLS.length).toBeGreaterThanOrEqual(5);
    for (const s of SKILLS) {
      const front = /^---\n([\s\S]*?)\n---\n/.exec(skill(s))?.[1] ?? '';
      const keys = front.split('\n').map((l) => l.split(':')[0]);
      // claude.ai and the Skills API refuse other keys.
      expect(keys, s).toEqual(['name', 'description']);
      expect(front, s).toContain(`name: ${s}`);
      const description = /description: (.*)/.exec(front)?.[1] ?? '';
      expect(description.length, s).toBeGreaterThan(80);
      expect(description.length, s).toBeLessThanOrEqual(1024);
    }
  });

  it('name only tools the server has', async () => {
    const h = await createHarness();
    const tools = new Set((await h.client.listTools()).tools.map((t) => t.name));
    const unknown: string[] = [];
    let named = 0;
    for (const s of SKILLS) {
      for (const m of skill(s).matchAll(TOOL_SHAPED)) {
        named++;
        if (!tools.has(m[1] ?? '')) unknown.push(`${s}: ${m[1]}`);
      }
    }
    expect(unknown).toEqual([]);
    expect(named).toBeGreaterThan(20);
  });

  it('name only inputs, fields and values the server has: every backticked snake_case name is in its source', () => {
    const source = (dir: string): string =>
      readdirSync(dir, { withFileTypes: true })
        .map((e) => (e.isDirectory() ? source(join(dir, e.name)) : e.name.endsWith('.ts') ? readFileSync(join(dir, e.name), 'utf8') : ''))
        .join('\n');
    const src = source(join(ROOT, 'src'));
    const unknown: string[] = [];
    for (const s of SKILLS) {
      for (const m of skill(s).matchAll(/`([a-z][a-z0-9]*(?:_[a-z0-9]+)+)`/g)) {
        const name = m[1] ?? '';
        if (!new RegExp(`\\b${name}\\b`).test(src)) unknown.push(`${s}: ${name}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  it('hold no dollar figure and never estimate contribution room (CLAUDE.md rules 6 and 7)', () => {
    for (const s of SKILLS) expect(skill(s), s).not.toMatch(/\$\s?\d/);
    // Every skill that handles room says it, not only the tax one.
    const room = SKILLS.filter((s) => /get_registered_room|cra_reported_room_cents/.test(skill(s)));
    expect(room).toEqual(expect.arrayContaining(['tax-season', 'registered-room', 'getting-started']));
    for (const s of room) expect(skill(s), s).toMatch(/never estimate contribution room/i);
  });

  it('report and never advise (CLAUDE.md rule 1); a renewal rate is the user’s, never predicted', () => {
    for (const s of SKILLS) expect(skill(s), s).not.toMatch(/\byou should\b|\bwe recommend\b|\bI recommend\b/i);
    expect(skill('mortgage-check')).toMatch(/Never predict a renewal rate/);
  });
});

describe('plugin launcher', () => {
  const launch = (env: Record<string, string>): { status: number | null; stdout: string; stderr: string } => {
    const r = spawnSync(process.execPath, [join(PLUGIN, 'server', 'launch.mjs')], { env: { PATH: process.env['PATH'] ?? '', SystemRoot: process.env['SystemRoot'] ?? '', ...env }, encoding: 'utf8', timeout: 30000 });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr };
  };

  it('runs an installed copy of its version without fetching anything', () => {
    const data = mkdtempSync(join(tmpdir(), 'fca-plugin-data-'));
    const dist = join(data, `server-${pkg.version}`, 'node_modules', 'finance-ca', 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'index.js'), "process.stderr.write('stub server ran\\n');\n");
    const r = launch({ CLAUDE_PLUGIN_DATA: data });
    expect(r).toMatchObject({ status: 0, stdout: '' });
    expect(r.stderr).toBe('stub server ran\n');
  });

  it('says what is wrong, on stderr, when started outside Claude Code', () => {
    const r = launch({});
    expect(r).toMatchObject({ status: 1, stdout: '' });
    expect(r.stderr).toMatch(/^finance-ca plugin: CLAUDE_PLUGIN_DATA is not set/);
  });
});
