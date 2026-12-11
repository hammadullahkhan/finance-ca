/**
 * Merchant normalization (doc 04 §5). Pure and deterministic: the merchant
 * is derived from raw_description and can always be recomputed.
 *
 *   "LONGO'S #27 BRAMPTON ON"       → "Longo's"
 *   "SQ *THE COFFEE PLACE"          → "The Coffee Place"
 *   "AMZN MKTP CA*2H4XY1"           → "Amazon"
 *   "TIM HORTONS #4821 BRAMPTON ON" → "Tim Hortons"
 *   "PAYPAL *NETFLIX"               → "Netflix"
 */
import aliasData from './merchant-aliases.json' with { type: 'json' };

export interface MerchantAlias {
  match: string;
  merchant: string;
  category?: string;
}

const PROVINCES = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'];
const PREFIXES = [...aliasData.processor_prefixes].sort((a, b) => b.length - a.length);
const CITIES = [...aliasData.cities].sort((a, b) => b.length - a.length);
export const ALIASES: readonly MerchantAlias[] = [...(aliasData.aliases as MerchantAlias[])].sort((a, b) => b.match.length - a.match.length);

/** Upper case with accents removed (CAFÉ → CAFE): how merchants, merchant rules and merchant filters compare text. */
export function foldText(s: string): string {
  return s.toUpperCase().normalize('NFD').replace(/\p{M}/gu, '');
}

/** Upper-cased description with processor prefixes, store numbers, location and reference noise removed. */
export function cleanDescription(raw: string): string {
  // Accents folded (CAFÉ → CAFE): banks and card networks print the same merchant both ways, and one
  // merchant must group as one. Œ/Æ have no decomposition and are kept.
  let s = foldText(raw).replace(/\s+/g, ' ').trim();

  // 1. Processor prefixes (repeat: "POS SQ *X").
  for (let changed = true; changed; ) {
    changed = false;
    for (const p of PREFIXES) {
      if (s.startsWith(p) && s.length > p.length) {
        s = s.slice(p.length).trim();
        changed = true;
      }
    }
  }
  s = s.replace(/\*/g, ' ').replace(/\s+/g, ' ').trim();

  // 2. Store number: everything from "#123" on is location detail.
  s = s.replace(/\s*#\s*\d+.*$/, '').trim();

  // 3. Trailing phone number, then "CITY PROV".
  s = s.replace(/\s+\d{3}[-. ]\d{3}[-. ]\d{4}$/, '').trim();
  const prov = PROVINCES.find((p) => s.endsWith(` ${p}`));
  if (prov) {
    const body = s.slice(0, -(prov.length + 1)).trim();
    const city = CITIES.find((c) => body.endsWith(` ${c}`));
    if (city) s = body.slice(0, -(city.length + 1)).trim();
    else {
      // Unknown city: assume one word, but only if something meaningful remains.
      const words = body.split(' ');
      s = words.length >= 3 ? words.slice(0, -1).join(' ') : body;
    }
  }

  // 4. Trailing reference blobs: tokens of 5+ letters/digits containing a digit.
  for (;;) {
    const m = /\s+([A-Z0-9]{5,})$/.exec(s);
    if (!m?.[1] || !/\d/.test(m[1])) break;
    s = s.slice(0, m.index).trim();
  }
  return s;
}

const titleCase = (s: string): string =>
  s
    .toLowerCase()
    .split(' ')
    .map((w) => (w.length === 0 ? w : (w[0] ?? '').toUpperCase() + w.slice(1)))
    .join(' ');

/** Longest alias that the cleaned description starts with, ending on a word boundary ("METRO" ≠ "METROLINX"). */
export function findAlias(cleaned: string): MerchantAlias | undefined {
  return ALIASES.find((a) => cleaned.startsWith(a.match) && !/[A-Z0-9]/.test(cleaned.charAt(a.match.length)));
}

/** Display merchant name, or null when nothing usable is left. */
export function normalizeMerchant(raw: string): string | null {
  const cleaned = cleanDescription(raw);
  if (cleaned === '') return null;
  return findAlias(cleaned)?.merchant ?? titleCase(cleaned);
}
