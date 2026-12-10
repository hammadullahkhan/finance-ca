/**
 * Release gate (CLAUDE.md rule 6, doc 05 §6): no dollar figure, limit, rate
 * or age cutoff lives in code. They change by policy and belong in
 * src/rules/data/*.json with provenance.
 *
 * Scans src/**\/*.ts except src/rules/data/ and fails on:
 *   1. "$" followed by a digit, anywhere (code, strings, comments);
 *   2. a numeric literal >= 1000;
 *   3. in src/rules/** only, a numeric literal outside the structural allowlist.
 * A line opts out with a trailing `// not-a-figure: <reason>`; every opt-out is
 * printed so review sees them.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const SRC = join(ROOT, 'src');
const RULES_ALLOWED = new Set([0, 1, 2, 12, 26, 52, 100]);
const OPT_OUT = /\/\/\s*not-a-figure:\s*\S/;
const LIMIT = 1000; // not-a-figure: the threshold doc 05 §6 sets

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return p === join(SRC, 'rules', 'data') ? [] : sourceFiles(p);
    return e.name.endsWith('.ts') ? [p] : [];
  });
}

interface Hit {
  file: string;
  line: number;
  why: string;
  text: string;
}

export function scan(file: string, source: string): { hits: Hit[]; optOuts: Hit[] } {
  const rel = relative(ROOT, file).split(sep).join('/');
  const inRules = rel.startsWith('src/rules/');
  const lines = source.split(/\r?\n/);
  const hits: Hit[] = [];
  const optOuts: Hit[] = [];
  const flag = (line: number, why: string): void => {
    const text = (lines[line - 1] ?? '').trim();
    const hit = { file: rel, line, why, text };
    if (OPT_OUT.test(lines[line - 1] ?? '')) optOuts.push(hit);
    else hits.push(hit);
  };

  lines.forEach((l, i) => {
    if (/\$\d/.test(l)) flag(i + 1, '"$" followed by a digit');
  });

  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
  // Braces are tracked so a `}` closing a template substitution resumes the template text, and any other `}` does not.
  const braces: ('block' | 'template')[] = [];
  for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
    if (tok === ts.SyntaxKind.OpenBraceToken) braces.push('block');
    else if (tok === ts.SyntaxKind.TemplateHead) braces.push('template');
    else if (tok === ts.SyntaxKind.CloseBraceToken) {
      if (braces[braces.length - 1] === 'template') {
        if (scanner.reScanTemplateToken(false) === ts.SyntaxKind.TemplateTail) braces.pop();
      } else braces.pop();
    }
    if (tok !== ts.SyntaxKind.NumericLiteral) continue;
    const value = Number(scanner.getTokenText().replace(/_/g, ''));
    const line = source.slice(0, scanner.getTokenStart()).split('\n').length;
    if (Math.abs(value) >= LIMIT) flag(line, `numeric literal ${scanner.getTokenText()} >= ${LIMIT}`);
    else if (inRules && !RULES_ALLOWED.has(value)) flag(line, `numeric literal ${scanner.getTokenText()} in src/rules (allowed: ${[...RULES_ALLOWED].join(', ')})`);
  }
  return { hits, optOuts };
}

describe('no hard-coded figures in src (doc 05 §6)', () => {
  const results = sourceFiles(SRC).map((f) => scan(f, readFileSync(f, 'utf8')));
  const hits = results.flatMap((r) => r.hits);
  const optOuts = results.flatMap((r) => r.optOuts);

  it('finds none', () => {
    expect(hits.map((h) => `${h.file}:${h.line} ${h.why}: ${h.text}`)).toEqual([]);
  });

  it('lists every opt-out for review', () => {
    if (optOuts.length > 0) console.info(`not-a-figure opt-outs (${optOuts.length}):\n` + optOuts.map((h) => `  ${h.file}:${h.line} ${h.text}`).join('\n'));
    for (const o of optOuts) expect(o.text).toMatch(OPT_OUT);
  });

  it('catches what it should (self-test)', () => {
    const fake = (path: string, src: string): string[] => scan(join(ROOT, path), src).hits.map((h) => h.why);
    expect(fake('src/x.ts', 'const limit = 7000;')).toHaveLength(1);
    expect(fake('src/x.ts', '// max is $7,000')).toHaveLength(1);
    expect(fake('src/x.ts', 'const s = `${a}0`; const n = 999;')).toEqual([]);
    expect(fake('src/x.ts', 'const big = 1_000_000;')).toHaveLength(1);
    expect(fake('src/x.ts', 'function f() { return 1; }\nconst x = 5000;')).toHaveLength(1);
    expect(fake('src/x.ts', 'const s = `a${`b${1}`}c`;\nconst x = 5000;')).toHaveLength(1);
    expect(fake('src/x.ts', 'const s = `${{ a: 1 }.a}`; const x = 5000;')).toHaveLength(1);
    expect(fake('src/x.ts', 'const year = 2026; // not-a-figure: example')).toEqual([]);
    expect(fake('src/rules/x.ts', 'const rate = 20;')).toHaveLength(1);
    expect(fake('src/rules/x.ts', 'const months = 12;')).toEqual([]);
    expect(fake('src/other/x.ts', 'const rate = 20;')).toEqual([]);
  });
});
