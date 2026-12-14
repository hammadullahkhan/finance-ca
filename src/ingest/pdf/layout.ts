/**
 * PDF text-layer extraction with layout-aware line reconstruction (doc 04
 * §3.2, task 4.1). No OCR: a scanned PDF has no text layer and yields no lines.
 *
 * pdfjs-dist gives text items with page coordinates. Items are grouped into
 * lines by baseline (y, within a tolerance), sorted left to right, and
 * neighbouring items are merged into one cell unless a column-sized gap
 * separates them. Per-bank parsers then read cells by position, never by
 * guessing across banks.
 *
 * Safety: the PDF is untrusted input. pdfjs is pinned past the known code-execution advisory, no fonts are loaded into a
 * renderer, and nothing is fetched: the standard font metrics are read from
 * the installed package on disk (CLAUDE.md rule 5).
 */
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export interface PdfCell {
  /** Left edge, in PDF points from the page's left. */
  x: number;
  /** Right edge. */
  right: number;
  text: string;
}

export interface PdfLine {
  page: number;
  /** Baseline, in points from the page's top (so lines sort top to bottom). */
  y: number;
  cells: PdfCell[];
  /** Cells joined with a single space. */
  text: string;
}

export interface PdfLayout {
  pages: number;
  lines: PdfLine[];
}

export const isPdf = (bytes: Buffer): boolean => bytes.subarray(0, 5).toString('latin1') === '%PDF-';

interface Item {
  x: number;
  right: number;
  y: number;
  size: number;
  text: string;
}

const LINE_TOLERANCE = 0.4; // fraction of the font size two baselines may differ by and still share a line
const CELL_GAP = 1.2; // a gap wider than this many font sizes starts a new cell (column)

/** Group positioned text items of one page into lines and cells. Exported for tests. */
export function groupLines(items: readonly Item[], page: number): PdfLine[] {
  const sorted = items.filter((i) => i.text.trim() !== '').sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: Item[][] = [];
  for (const it of sorted) {
    const row = rows[rows.length - 1];
    const head = row?.[0];
    if (row && head && Math.abs(it.y - head.y) <= Math.max(head.size, it.size) * LINE_TOLERANCE) row.push(it);
    else rows.push([it]);
  }
  return rows.map((row) => {
    row.sort((a, b) => a.x - b.x);
    const cells: PdfCell[] = [];
    let size = 0;
    for (const it of row) {
      const last = cells[cells.length - 1];
      if (last && it.x - last.right <= Math.max(size, it.size) * CELL_GAP) {
        const space = it.x - last.right > it.size * 0.15 && !last.text.endsWith(' ') && !it.text.startsWith(' ');
        last.text += (space ? ' ' : '') + it.text;
        last.right = Math.max(last.right, it.right);
      } else cells.push({ x: it.x, right: it.right, text: it.text });
      size = it.size;
    }
    for (const c of cells) c.text = c.text.replace(/\s+/g, ' ').trim();
    const y = row[0]?.y ?? 0;
    return { page, y, cells, text: cells.map((c) => c.text).join(' ') };
  });
}

const require = createRequire(import.meta.url);

/**
 * pdfjs's font files, read from its own package folder. Named `fetch` because pdfjs calls it that; it only reads a
 * file. Without it pdfjs picks a reader by guessing where it runs, and one of its guesses uses the network stack.
 */
class PackageFiles {
  readonly fetch = async ({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> => {
    if (kind !== 'standardFontDataUrl') throw new Error(`no ${kind} files`);
    return new Uint8Array(await readFile(join(dirname(require.resolve('pdfjs-dist/package.json')), 'standard_fonts', basename(filename))));
  };
}

/** Text layer of every page, as lines in reading order. Throws on an encrypted or corrupt file. */
export async function extractPdfLayout(bytes: Buffer): Promise<PdfLayout> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // Started as a Claude Desktop extension the server runs inside an Electron process, which pdfjs takes for a browser:
  // it then wants the address of a worker script and refuses every file. Loading the worker here registers it, so pdfjs
  // runs it in this process wherever it thinks it is.
  await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
  // pdfjs 6 dropped the isEvalSupported option; 6.2.108+ is required (GHSA-hq66-cqwq-w95j affects earlier 5.x/6.x).
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    disableFontFace: true,
    useSystemFonts: false,
    verbosity: 0,
    useWorkerFetch: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    BinaryDataFactory: PackageFiles,
  });
  const doc = await task.promise;
  try {
    const lines: PdfLine[] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const page = await doc.getPage(n);
      const height = page.view[3] ?? 0;
      const content = await page.getTextContent();
      const items: Item[] = [];
      for (const raw of content.items) {
        if (!('str' in raw)) continue;
        const [a = 0, b = 0, , d = 0, e = 0, f = 0] = raw.transform as number[];
        const size = Math.hypot(a, b) || Math.abs(d) || 1;
        items.push({ x: e, right: e + raw.width, y: height - f, size, text: raw.str });
      }
      lines.push(...groupLines(items, n));
      page.cleanup();
    }
    return { pages: doc.numPages, lines };
  } finally {
    await task.destroy();
  }
}
