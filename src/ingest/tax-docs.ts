/**
 * T4 slips and notices of assessment as PDF files (doc 04 §3.4). PROVISIONAL: written from the published box numbers
 * and the wording of CRA's RRSP deduction limit statement, not checked against a real file yet.
 *
 * The server reads the figures itself, so only figures reach the model: the name, address and SIN printed on the same
 * page never do. Nothing here guesses a figure that is not printed (rule 7): a box or line not found is listed in
 * not_found, and the model asks the user for it.
 */
import { parseStatementAmount } from '../money.js';

export type TaxDocumentKind = 't4' | 'notice_of_assessment';

export interface TaxDocumentReading {
  document: TaxDocumentKind;
  tax_year: number | null;
  /** record_income_slip fields (T4), or the RRSP statement's lines (notice of assessment), in cents. */
  figures: Record<string, number>;
  /** T4 boxes record_income_slip does not store, shown for the record: pension adjustment, RPP, union dues, donations. */
  other_boxes: Record<string, number>;
  /** Notice of assessment: the year its RRSP deduction limit is for (the year after the one assessed). */
  limit_year: number | null;
  not_found: string[];
  /** Why the figures cannot be trusted as read, or null. */
  problem: string | null;
}

/** An amount with cents, English or French: 65,000.00, 65 000,00 (a space or no-break space), 1234.56. */
const AMOUNT = String.raw`-?\$?\s?(?:\d{1,3}(?:[ ,\u00a0]\d{3})+|\d+)[.,]\d{2}(?:\s?\$)?`;
const amountIn = (text: string): number | null => {
  const m = new RegExp(AMOUNT).exec(text);
  return m ? parseStatementAmount(m[0].replace(/\s/g, ' ').trim()) : null;
};

export function taxDocumentKind(text: string): TaxDocumentKind | null {
  if (/notice of (?:re)?assessment|avis de (?:nouvelle )?cotisation/i.test(text)) return 'notice_of_assessment';
  if (/\bT4\b/.test(text) && /statement of remuneration paid|[ée]tat de la r[ée]mun[ée]ration pay[ée]e/i.test(text)) return 't4';
  return null;
}

/** The figures of a T4 or notice of assessment, or null when the text is neither. */
export function readTaxDocument(lines: readonly string[]): TaxDocumentReading | null {
  const kind = taxDocumentKind(lines.join('\n'));
  if (kind === 't4') return readT4(lines);
  if (kind === 'notice_of_assessment') return readNoa(lines);
  return null;
}

/** T4 boxes, and the record_income_slip field each fills. QPP boxes 17/17A fill the CPP fields (doc 05 §3). */
const T4_FIELDS: Readonly<Record<string, string>> = {
  '14': 'employment_income_cents',
  '16': 'cpp_cents',
  '17': 'cpp_cents',
  '16A': 'cpp2_cents',
  '17A': 'cpp2_cents',
  '18': 'ei_cents',
  '20': 'rpp_cents',
  '22': 'income_tax_deducted_cents',
  '44': 'union_dues_cents',
  '55': 'ppip_cents',
};
const T4_OTHER: Readonly<Record<string, string>> = { '46': 'charitable_donations_cents', '52': 'pension_adjustment_cents' };
const BOX = /(?:^|\s)(?:box\s*|case\s*)?(16A|17A|14|16|17|18|20|22|44|46|52|55)(?=\s|$)/gi;

function readT4(lines: readonly string[]): TaxDocumentReading {
  const seen = new Map<string, Set<number>>();
  for (const line of lines) {
    // A French amount groups thousands with a space ("16 500,00"): its first group is not box 16.
    const amounts = [...line.matchAll(new RegExp(AMOUNT, 'g'))].map((m) => [m.index, m.index + m[0].length] as const);
    const hits = [...line.matchAll(BOX)].filter((h) => {
      const at = (h.index ?? 0) + h[0].length - (h[1] ?? '').length;
      return !amounts.some(([from, to]) => at >= from && at < to);
    });
    hits.forEach((h, i) => {
      const box = (h[1] ?? '').toUpperCase();
      // The amount between this box number and the next one on the line: a slip prints "14 Employment income 65,000.00".
      const end = hits[i + 1]?.index ?? line.length;
      const cents = amountIn(line.slice((h.index ?? 0) + h[0].length, end));
      if (cents === null) return;
      const set = seen.get(box) ?? new Set<number>();
      set.add(cents);
      seen.set(box, set);
    });
  }
  const figures: Record<string, number> = {};
  const other: Record<string, number> = {};
  const problems: string[] = [];
  for (const [box, amounts] of seen) {
    const field = T4_FIELDS[box] ?? T4_OTHER[box];
    if (field === undefined) continue;
    // A PDF often holds two copies of the slip; different amounts in one box mean two slips, or a misread.
    if (amounts.size > 1) {
      problems.push(`box ${box} shows ${String(amounts.size)} different amounts (two slips in one file, or a misread)`);
      continue;
    }
    const [cents] = [...amounts];
    if (cents === undefined) continue;
    if (T4_FIELDS[box] !== undefined) figures[field] = cents;
    else other[field] = cents;
  }
  const notFound = ['employment_income_cents', 'income_tax_deducted_cents'].filter((f) => figures[f] === undefined);
  const deducted = ['income_tax_deducted_cents', 'cpp_cents', 'cpp2_cents', 'ei_cents', 'ppip_cents', 'rpp_cents', 'union_dues_cents'].reduce((t, f) => t + (figures[f] ?? 0), 0);
  const income = figures['employment_income_cents'];
  if (income !== undefined && deducted > income) problems.push('the deductions read add up to more than box 14, so a box was misread');
  const year = lines.map((l) => /\b(?:year|ann[ée]e)\b\D{0,20}(20\d\d)\b/i.exec(l)?.[1]).find((y) => y !== undefined);
  return {
    document: 't4',
    tax_year: year === undefined ? null : Number(year),
    figures,
    other_boxes: other,
    limit_year: null,
    not_found: notFound,
    problem: problems.length > 0 ? problems.join('; ') : null,
  };
}

/**
 * The notice's RRSP deduction limit statement: the limit for next year, the unused contributions available to deduct,
 * and the available contribution room, which is the first less the second. The FHSA participation room when printed.
 */
const NOA_LINES: readonly { field: string; label: RegExp }[] = [
  { field: 'rrsp_deduction_limit_cents', label: /RRSP(?:\/PRPP)? deduction limit for (20\d\d)|maximum d[ée]ductible au titre des REER(?:\/RPAC)? pour (20\d\d)/i },
  { field: 'unused_rrsp_contributions_cents', label: /unused RRSP[^\n]{0,40}?contributions[^\n]{0,80}?for (20\d\d)|cotisations[^\n]{0,40}?inutilis[ée]es[^\n]{0,60}?pour (20\d\d)/i },
  { field: 'available_contribution_room_cents', label: /available contribution room for (20\d\d)|droits de cotisation disponibles pour (20\d\d)/i },
  { field: 'fhsa_participation_room_cents', label: /FHSA participation room for (20\d\d)|droits de participation (?:au|à un) CELIAPP pour (20\d\d)/i },
];

function readNoa(lines: readonly string[]): TaxDocumentReading {
  // The statement names two years: last year's limit (its first line) and next year's. The latest is the one stated.
  const found = new Map<string, { year: number; cents: number }>();
  const problems: string[] = [];
  for (const line of lines) {
    for (const { field, label } of NOA_LINES) {
      const m = label.exec(line);
      if (!m) continue;
      const year = Number(m[1] ?? m[2]);
      const cents = amountIn(line.slice((m.index ?? 0) + m[0].length));
      if (cents === null) continue;
      const prev = found.get(field);
      if (prev && prev.year === year && prev.cents !== cents) problems.push(`${field} for ${String(year)} is printed with two amounts`);
      if (!prev || year >= prev.year) found.set(field, { year, cents });
    }
  }
  const figures: Record<string, number> = {};
  for (const [field, v] of found) figures[field] = v.cents;
  const limit = found.get('rrsp_deduction_limit_cents');
  const unused = found.get('unused_rrsp_contributions_cents');
  const room = found.get('available_contribution_room_cents');
  // The statement's own arithmetic: limit - unused = available room. A misread digit breaks it.
  if (limit && unused && room && limit.year === unused.year && limit.year === room.year && limit.cents - unused.cents !== room.cents) {
    problems.push('the RRSP deduction limit minus the unused contributions does not equal the available contribution room, so a line was misread');
  }
  const assessed = lines.map((l) => /(?:notice of (?:re)?assessment|avis de (?:nouvelle )?cotisation)\D{0,40}(20\d\d)/i.exec(l)?.[1]).find((y) => y !== undefined);
  return {
    document: 'notice_of_assessment',
    tax_year: assessed !== undefined ? Number(assessed) : limit ? limit.year - 1 : null,
    figures,
    other_boxes: {},
    limit_year: limit ? limit.year : null,
    not_found: limit ? [] : ['rrsp_deduction_limit_cents'],
    problem: problems.length > 0 ? problems.join('; ') : null,
  };
}
