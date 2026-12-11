/**
 * Invariant: a stored export, re-encoded or re-saved, adds nothing. Each
 * transform is something a user's tools do to a file between two downloads or
 * on opening it: Excel's re-save (ISO dates, dropped trailing zeros, blank
 * rows, CRLF, Windows-1252), French-locale and "Unicode text" saves
 * (semicolons, tabs, UTF-16), a byte-order mark, decomposed accents. Every
 * synthetic CSV fixture of every bank, each transform alone and in the
 * combinations a real save produces.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'csv-parse/sync';
import { describe, expect, it } from 'vitest';
import { isoDate } from '../src/ingest/dates.js';
import { createHarness } from './helpers/harness.js';

// Synthetic rows run to the end of December 2026; ingest refuses rows dated after its today.
const AFTER_FIXTURES = (): string => '2027-01-15T00:00:00.000Z';

type Table = string[][];
type Transform = { name: string; table?: (t: Table) => Table; text?: (s: string) => string; encode?: (s: string) => Buffer };

const SLASH = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/;

const write = (t: Table, sep: string, eol: string): string =>
  t.map((r) => r.map((c) => (c.includes(sep) || c.includes('"') || c.includes('\n') ? `"${c.replace(/"/g, '""')}"` : c)).join(sep)).join(eol) + eol;

const mapCells = (f: (c: string) => string) => (t: Table): Table => t.map((r) => r.map(f));

const TRANSFORMS: Transform[] = [
  { name: 'CRLF', text: (s) => s.replace(/\r?\n/g, '\r\n') },
  { name: 'UTF-8 BOM', encode: (s) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(s, 'utf8')]) },
  { name: 'NFD', text: (s) => s.normalize('NFD') },
  { name: 'Windows-1252', encode: (s) => Buffer.from(s, 'latin1') },
  { name: 'UTF-16LE', encode: (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]) },
  { name: 'semicolons', table: (t) => t },
  { name: 'tabs', table: (t) => t },
  { name: 'ISO dates', table: mapCells((c) => { const m = SLASH.exec(c.trim()); return m ? (isoDate(Number(m[3]), Number(m[1]), Number(m[2])) ?? c) : c; }) },
  { name: 'trailing zeros dropped', table: mapCells((c) => (/^-?\d+\.\d{2}$/.test(c.trim()) ? String(Number(c)) : c)) },
  { name: 'blank rows', table: (t) => [...t, (t[0] ?? []).map(() => ''), (t[0] ?? []).map(() => '')] },
];

const SEP: Record<string, string> = { semicolons: ';', tabs: '\t' };

function apply(original: string, chain: Transform[]): Buffer {
  let table: Table = parse(original, { relax_column_count: true, relax_quotes: true, skip_empty_lines: true, bom: true });
  let sep = ',';
  for (const t of chain) {
    if (t.table) table = t.table(table);
    sep = SEP[t.name] ?? sep;
  }
  let text = write(table, sep, '\n');
  for (const t of chain) if (t.text) text = t.text(text);
  const enc = chain.find((t) => t.encode)?.encode ?? ((s: string) => Buffer.from(s, 'utf8'));
  return enc(text);
}

const COMBOS: string[][] = [
  ...TRANSFORMS.map((t) => [t.name]),
  ['ISO dates', 'trailing zeros dropped', 'blank rows', 'CRLF', 'Windows-1252'], // Excel on Windows, English
  ['semicolons', 'trailing zeros dropped', 'CRLF', 'Windows-1252'], // Excel, French locale
  ['tabs', 'CRLF', 'UTF-16LE'], // Excel "Unicode text"
  ['NFD', 'UTF-8 BOM'], // macOS tools
];

const fixtures: { file: string; text: string }[] = [];
for (const dir of ['td-chequing-csv', 'td-credit-card-csv', ...readdirSync('test/fixtures/bank-csv').map((b) => join('bank-csv', b))]) {
  for (const f of readdirSync(join('test/fixtures', dir))) {
    if (f.endsWith('.csv')) fixtures.push({ file: join(dir, f), text: readFileSync(join('test/fixtures', dir, f), 'utf8') });
  }
}

describe.each(fixtures)('$file', ({ file, text }) => {
  it.each(COMBOS.map((c) => [c.join(' + '), c]))('%s adds nothing', async (_label, names) => {
    const chain = (names as string[]).map((n) => TRANSFORMS.find((t) => t.name === n) ?? (() => { throw new Error(n); })());
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    const name = file.replace(/[\\/]/g, '-');
    const first = (await h.call('ingest_statement', { path: h.putStatement(name, text) })) as Record<string, unknown>;
    if (first['status'] !== 'ok') return; // not detectable without bank/format: covered by the parser tests
    const before = h.ctx.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
    const again = (await h.call('ingest_statement', { path: h.putStatement('copy-' + name, apply(text, chain)) }).catch((e: unknown) => ({ error: String(e) }))) as Record<string, unknown>;
    // Identical bytes (a transform that changes nothing in this file) are already_ingested.
    const status = again['status'] === 'already_ingested' ? 'ok' : again['status'];
    expect({ status, error: again['error'], inserted: again['transactions_inserted'] ?? 0 }).toEqual({ status: 'ok', error: undefined, inserted: 0 });
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get()).toBe(before);
  });
});

// OFX/QFX: only byte-level transforms apply (no table to rewrite). Tags are ASCII, so every encoding keeps them.
const OFX_COMBOS = [['CRLF'], ['UTF-8 BOM'], ['NFD'], ['Windows-1252'], ['CRLF', 'Windows-1252'], ['NFD', 'UTF-8 BOM']];
const ofxFixtures = readdirSync('test/fixtures/ofx')
  .filter((f) => !f.startsWith('malformed'))
  .map((f) => ({ file: f, text: readFileSync(join('test/fixtures/ofx', f), 'utf8').replace(/\r\n/g, '\n') }));

function applyText(original: string, names: string[]): Buffer {
  const chain = names.map((n) => TRANSFORMS.find((t) => t.name === n) ?? (() => { throw new Error(n); })());
  let text = original;
  for (const t of chain) if (t.text) text = t.text(text);
  return (chain.find((t) => t.encode)?.encode ?? ((s: string) => Buffer.from(s, 'utf8')))(text);
}

describe.each(ofxFixtures)('ofx/$file', ({ file, text }) => {
  it.each(OFX_COMBOS.map((c) => [c.join(' + '), c]))('%s adds nothing', async (_label, names) => {
    const h = await createHarness({}, { clock: AFTER_FIXTURES });
    const first = (await h.call('ingest_statement', { path: h.putStatement(file, text) })) as Record<string, unknown>;
    expect(first['status']).toBe('ok');
    const before = h.ctx.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get();
    const again = (await h.call('ingest_statement', { path: h.putStatement('copy-' + file, applyText(text, names as string[])) }).catch((e: unknown) => ({ error: String(e) }))) as Record<string, unknown>;
    const status = again['status'] === 'already_ingested' ? 'ok' : again['status'];
    expect({ status, error: again['error'], inserted: again['transactions_inserted'] ?? 0 }).toEqual({ status: 'ok', error: undefined, inserted: 0 });
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM transactions').pluck().get()).toBe(before);
  });
});
