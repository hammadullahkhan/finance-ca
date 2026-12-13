/**
 * Robustness: every parser, fed mutated copies of every fixture, either
 * returns a well-formed result or refuses the file with a plain `Error` that
 * says why. A TypeError / RangeError (an internal bug) fails the test, as does
 * a row that breaks the storage invariants (integer cents, real ISO dates,
 * last-4 mask) or a parse slow enough to suggest a runaway regex.
 *
 * Mutations come from a seeded PRNG, so a failure is reproducible from its
 * fixture name and mutant index.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PARSERS } from '../../src/ingest/registry.js';
import type { PdfLayout } from '../../src/ingest/pdf/layout.js';
import { extractPdfLayout } from '../../src/ingest/pdf/layout.js';
import type { ParseResult, ParserInput, StatementParser } from '../../src/ingest/types.js';
import { makePdf } from '../helpers/make-pdf.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');
const MUTANTS = 60;
const SLOW_MS = 1000; // generous for slow CI runners; a runaway regex takes far longer

/** mulberry32: small, seeded, good enough to pick mutations. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NASTY = ['"', ',', '\n', '\r\n', ';', '<', '>', '-', '--', '$', '.', '0', '9', '(', ')', ' ', '\t', ' ', '﻿', '\u0000', 'é', '/', '13/45/2026', '9999999999999999', '-0.005', 'NaN', '1e308'];

function mutateText(text: string, r: () => number): string {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  const at = (s: string): number => Math.floor(r() * (s.length + 1));
  let s = text;
  const ops = 1 + Math.floor(r() * 3);
  for (let i = 0; i < ops; i++) {
    const lines = s.split('\n');
    const li = Math.floor(r() * lines.length);
    switch (Math.floor(r() * 8)) {
      case 0: s = s.slice(0, at(s)); break; // truncate
      case 1: lines.splice(li, 1); s = lines.join('\n'); break; // drop a line
      case 2: lines.splice(li, 0, lines[li] ?? ''); s = lines.join('\n'); break; // duplicate a line
      case 3: { const lj = Math.floor(r() * lines.length); [lines[li], lines[lj]] = [lines[lj] ?? '', lines[li] ?? '']; s = lines.join('\n'); break; } // swap
      case 4: { const p = at(s); s = s.slice(0, p) + pick(NASTY) + s.slice(p); break; } // insert
      case 5: { const p = at(s); s = s.slice(0, p) + s.slice(p + 1 + Math.floor(r() * 5)); break; } // delete a few chars
      case 6: { const p = at(s); s = s.slice(0, p) + 'x'.repeat(20000) + s.slice(p); break; } // huge field
      default: s = s.replace(/\d/, () => pick(['', '-', '.', '99999999', 'O'])); break; // corrupt a digit
    }
  }
  return s;
}

function mutateLayout(layout: PdfLayout, r: () => number): PdfLayout {
  const lines = layout.lines.map((l) => ({ ...l, cells: l.cells.map((c) => ({ ...c })) }));
  const ops = 1 + Math.floor(r() * 3);
  for (let i = 0; i < ops; i++) {
    const li = Math.floor(r() * lines.length);
    const line = lines[li];
    switch (Math.floor(r() * 4)) {
      case 0: lines.splice(li, 1); break;
      case 1: lines.length = Math.floor(r() * lines.length); break;
      case 2:
        if (line && line.cells.length > 0) {
          const ci = Math.floor(r() * line.cells.length);
          const cell = line.cells[ci];
          if (cell) cell.text = mutateText(cell.text, r);
        }
        break;
      default:
        if (line) line.cells.splice(Math.floor(r() * line.cells.length), 1);
    }
    for (const l of lines) l.text = l.cells.map((c) => c.text).join(' ');
  }
  return { pages: layout.pages, lines };
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})$/;
function isRealDate(d: string): boolean {
  const m = ISO.exec(d);
  if (!m) return false;
  const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, da)); // only to validate the calendar date
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === da;
}

function invariantProblems(r: ParseResult): string[] {
  const out: string[] = [];
  const cents = (v: number | null | undefined, what: string): void => {
    if (v !== null && v !== undefined && !Number.isSafeInteger(v)) out.push(`${what} is not integer cents: ${v}`);
  };
  cents(r.openingBalanceCents, 'opening balance');
  cents(r.closingBalanceCents, 'closing balance');
  if (r.accountHint.mask !== undefined && !/^\d{1,4}$/.test(r.accountHint.mask)) out.push(`mask is not last-4 digits: ${r.accountHint.mask}`);
  if (r.period && (!isRealDate(r.period.from) || !isRealDate(r.period.to))) out.push(`period is not real dates: ${JSON.stringify(r.period)}`);
  for (const row of r.rows) {
    cents(row.amountCents, `row ${row.line ?? '?'} amount`);
    cents(row.balanceCents, `row ${row.line ?? '?'} balance`);
    if (!isRealDate(row.txnDate)) out.push(`row ${row.line ?? '?'} txnDate ${row.txnDate}`);
    if (row.postedDate !== undefined && !isRealDate(row.postedDate)) out.push(`row ${row.line ?? '?'} postedDate ${row.postedDate}`);
    if (typeof row.rawDescription !== 'string') out.push(`row ${row.line ?? '?'} description is not a string`);
  }
  for (const f of r.failedRows) if (!Number.isInteger(f.line) || typeof f.reason !== 'string' || f.reason === '') out.push(`failed row without line/reason: ${JSON.stringify(f)}`);
  return out;
}

/** Run detect + parse; return a list of problems (empty = fine). */
function exercise(parser: StatementParser, input: ParserInput): string[] {
  const problems: string[] = [];
  try {
    const d = parser.detect(input);
    if (!(d.confidence >= 0 && d.confidence <= 1)) problems.push(`detect confidence ${d.confidence}`);
  } catch (err) {
    problems.push(`detect threw ${String(err)}`);
  }
  const t0 = performance.now();
  try {
    problems.push(...invariantProblems(parser.parse(input)));
  } catch (err) {
    // A deliberate refusal is a plain Error with a message; anything else is a bug.
    if (!(err instanceof Error) || err.constructor !== Error || err.message === '') problems.push(`parse threw ${err instanceof Error ? `${err.constructor.name}: ${err.message}` : String(err)}`);
  }
  const ms = performance.now() - t0;
  if (ms > SLOW_MS) problems.push(`parse took ${Math.round(ms)} ms`);
  return problems.map((p) => `${parser.id}: ${p}`);
}

function textFixtures(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return textFixtures(p);
    return /\.(csv|ofx|qfx)$/i.test(name) ? [p] : [];
  });
}

// Hundreds of parses per test: past vitest's 5 s default on a slow CI machine. A slow single parse is still caught (SLOW_MS).
const SUITE_TIMEOUT_MS = 60_000;

describe('parser robustness under mutated input', () => {
  const files = textFixtures(FIXTURES);

  it('finds the fixtures', () => {
    expect(files.length).toBeGreaterThanOrEqual(18);
  });

  it('degenerate inputs', () => {
    const problems: string[] = [];
    for (const raw of ['', ' ', '\n\n\n', '﻿', '\u0000\u0000', ',,,,', '"', '<OFX>', 'x'.repeat(100000)]) {
      for (const p of PARSERS) problems.push(...exercise(p, { bytes: Buffer.from(raw, 'utf8'), filename: 'x.csv' }));
      for (const p of PARSERS) problems.push(...exercise(p, { bytes: Buffer.from(raw, 'utf8'), filename: 'x.pdf', pdf: { pages: 0, lines: [] } }));
    }
    expect(problems).toEqual([]);
  });

  it.each(files.map((f) => [relative(FIXTURES, f).replaceAll('\\', '/'), f]))('%s', (_name, file) => {
    const text = readFileSync(file, 'utf8');
    const problems: string[] = [];
    for (let i = 0; i < MUTANTS; i++) {
      const bytes = Buffer.from(mutateText(text, rng(i + 1)), 'utf8');
      const filename = file.replace(/^.*[\\/]/, '');
      for (const p of PARSERS) problems.push(...exercise(p, { bytes, filename }).map((x) => `mutant ${i}: ${x}`));
    }
    expect(problems).toEqual([]);
  }, SUITE_TIMEOUT_MS);

  it.each(['typical.txt', 'edge-year-end.txt'])('td-credit-card-pdf/%s (mutated text layer)', async (name) => {
    const bytes = makePdf(readFileSync(join(FIXTURES, 'td-credit-card-pdf', name), 'utf8'));
    const layout = await extractPdfLayout(bytes);
    const problems: string[] = [];
    for (let i = 0; i < MUTANTS * 2; i++) {
      const input = { bytes, filename: name.replace('.txt', '.pdf'), pdf: mutateLayout(layout, rng(1000 + i)) };
      for (const p of PARSERS) problems.push(...exercise(p, input).map((x) => `mutant ${i}: ${x}`));
    }
    expect(problems).toEqual([]);
  }, SUITE_TIMEOUT_MS);
});
