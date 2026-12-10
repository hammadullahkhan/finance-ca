/**
 * Writes a minimal, uncompressed PDF from a text spec, so PDF fixtures are
 * reviewable text (and scannable by the private-data hook) instead of binaries.
 *
 * Spec: one PDF line per text line, top to bottom, 14 pt apart. Each cell is
 * "@<x> <text>"; a line "---page---" starts a new page; "#" lines are comments.
 */
const PAGE_W = 612;
const PAGE_H = 792;
const TOP = 740;
const STEP = 14;

const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

export function makePdf(spec: string): Buffer {
  const pages: string[][] = [[]];
  for (const raw of spec.split(/\r?\n/)) {
    if (raw.startsWith('#')) continue;
    if (raw.trim() === '---page---') {
      pages.push([]);
      continue;
    }
    pages[pages.length - 1]?.push(raw);
  }
  const streams = pages.map((lines) =>
    lines
      .map((line, i) => {
        const y = TOP - i * STEP;
        return [...line.matchAll(/@(\d+) ([^@]*)/g)].map((m) => `BT /F1 9 Tf 1 0 0 1 ${m[1]} ${y} Tm (${esc((m[2] ?? '').trimEnd())}) Tj ET`).join('\n');
      })
      .filter((s) => s !== '')
      .join('\n'),
  );

  // Objects: 1 catalog, 2 pages, 3 font, then (page, content) pairs.
  const objs: string[] = [];
  const kids = streams.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objs.push('<< /Type /Catalog /Pages 2 0 R >>');
  objs.push(`<< /Type /Pages /Kids [${kids}] /Count ${streams.length} >>`);
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  streams.forEach((s, i) => {
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(s, 'latin1')} >>\nstream\n${s}\nendstream`);
  });

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
