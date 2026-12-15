/**
 * Money helpers — the ONLY place money math lives (CLAUDE.md rule 2).
 *
 * All money is an integer number of cents: 45 dollars 30 cents is 4530.
 * Outflow is negative, inflow positive (rule 3).
 * Rates are plain numbers, never money; rate × money is computed in floating
 * point here and rounded straight back to cents by roundCents() (doc 01 §5.1).
 */

export type Cents = number;

/**
 * Largest magnitude accepted for a money input or fact (a hundred billion dollars). Far
 * beyond any household figure, and small enough that sums and rate products of
 * many inputs stay safe integers (Number.MAX_SAFE_INTEGER is ~9e15).
 */
export const MAX_INPUT_CENTS = 10_000_000_000_000; // not-a-figure: input sanity bound, not a policy figure

export class MoneyError extends Error {
  override name = 'MoneyError';
}

/** Throws unless `n` is a safe integer number of cents. */
export function assertCents(n: number, what = 'amount'): Cents {
  if (!Number.isSafeInteger(n)) {
    throw new MoneyError(`${what} must be an integer number of cents, got ${String(n)}`);
  }
  return n;
}

/**
 * Parses a dollar amount as written on a statement into cents, without ever
 * going through a float.
 *
 * Accepts: "45.30", "45.3", "45", "1,234.56", "-12.30", any of these with a
 * dollar sign before the number or before/after a leading minus,
 * "(12.30)" (accounting negative), "12.30-" (trailing minus, used by some card
 * statements), surrounding whitespace.
 * Rejects anything else, including more than two decimals and empty strings.
 */
export function parseCents(text: string): Cents {
  let s = text.trim();
  if (s === '') throw new MoneyError('empty amount');

  // At most ONE sign marker. Two markers ("--5", "(-5)") are rejected rather
  // than cancelled out: a silently flipped sign is the worst bug a finance
  // tool can have.
  let signs = 0;
  if (s.startsWith('(') && s.endsWith(')')) {
    signs++;
    s = s.slice(1, -1).trim();
  }
  if (s.endsWith('-')) {
    signs++;
    s = s.slice(0, -1).trim();
  }
  if (s.startsWith('-')) {
    signs++;
    s = s.slice(1).trim();
  }
  if (s.startsWith('$')) s = s.slice(1).trim();
  if (s.startsWith('-')) {
    signs++;
    s = s.slice(1).trim();
  }
  if (signs > 1) throw new MoneyError(`more than one sign in ${JSON.stringify(text)}`);
  const negative = signs === 1;

  const m = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new MoneyError(`not a money amount: ${JSON.stringify(text)}`);

  const dollars = (m[1] ?? '').replace(/,/g, '');
  const fraction = (m[2] ?? '').padEnd(2, '0');
  const cents = Number(dollars) * 100 + Number(fraction);
  assertCents(cents, `amount ${JSON.stringify(text)}`);
  return negative && cents !== 0 ? -cents : cents;
}

/**
 * An amount as a bank export prints it, in English or French Canadian form, to
 * cents. French adds: a comma decimal with exactly two digits ("12,34"), spaces
 * (including no-break and narrow no-break spaces) between thousands
 * ("1 234,56"), and the dollar sign after the number ("12,34 $"). A comma
 * followed by exactly two digits, in text with no period, cannot be an English
 * thousands separator (that takes three digits), so the reading is unambiguous.
 * Everything else is left to parseCents, which rejects rather than guesses.
 */
export function parseStatementAmount(text: string): Cents {
  let s = text.replace(/[\u00a0\u202f]/g, ' ').trim();
  // The minus sign U+2212 (typeset and some French exports) is a minus; a leading plus is no sign.
  s = s.replace(/\u2212/g, '-').replace(/^\+(?=[\d$.])/, '');
  // "12,34 $", "-12,34 $", "12,34 $-", "(12,34 $)": dollar sign after the number.
  s = s.replace(/\s*\$\s*([)-]?)$/, (_m, tail: string) => tail);
  // Spaces between digit groups: "1 234,56", "1 234.56".
  s = s.replace(/(\d) (?=\d{3}(?!\d))/g, (_m, digit: string) => digit);
  // Comma decimal: exactly two digits after the only comma, no period anywhere.
  if (!s.includes('.') && /^[^,]*,\d{2}\)?-?$/.test(s)) s = s.replace(',', '.');
  return parseCents(s);
}

/** Dollar-sign, thousands-separated, two decimals, minus first. Presentation only — never parse this back. */
export function formatCents(cents: Cents): string {
  assertCents(cents);
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const rem = (abs % 100).toString().padStart(2, '0');
  return `${cents < 0 ? '-' : ''}$${dollars}.${rem}`;
}

/** "-1234.50": two decimals, minus first, no dollar sign or separators, so a spreadsheet reads it as a number. */
export function plainCents(cents: Cents): string {
  assertCents(cents);
  const abs = Math.abs(cents);
  return `${cents < 0 ? '-' : ''}${Math.floor(abs / 100).toString()}.${(abs % 100).toString().padStart(2, '0')}`;
}

/**
 * Rounds a fractional number of cents to an integer, half away from zero:
 * 2.5 → 3, -2.5 → -3, 2.4 → 2.
 *
 * A few ULPs of tolerance absorb float error, so a value that is 2.5 in exact
 * arithmetic but computes as 2.4999999999999996 still rounds to 3.
 */
export function roundCents(x: number): Cents {
  if (!Number.isFinite(x)) throw new MoneyError(`cannot round ${String(x)} to cents`);
  const a = Math.abs(x);
  const r = Math.floor(a + 0.5 + a * 8 * Number.EPSILON);
  const out = x < 0 ? -r : r;
  return assertCents(out === 0 ? 0 : out, 'rounded amount');
}

/** cents × rate, rounded. `rate` is a fraction: 0.2 means 20%. */
export function applyRate(cents: Cents, rate: number): Cents {
  assertCents(cents);
  if (!Number.isFinite(rate)) throw new MoneyError(`invalid rate ${String(rate)}`);
  return roundCents(cents * rate);
}

/** cents × percent / 100, rounded. `percent` is 4.89 for 4.89%. */
export function applyPercent(cents: Cents, percent: number): Cents {
  return applyRate(cents, percent / 100);
}

/** Sum of integer cents; throws if any input is not cents or the total overflows. */
export function sumCents(values: Iterable<Cents>): Cents {
  let total = 0;
  for (const v of values) {
    assertCents(v);
    total += v;
  }
  return assertCents(total, 'sum');
}

/**
 * Smallest whole-cent amount whose exact `percent` share reaches `target`
 * (no credit for rounding up). Used for "contribution that attracts the full
 * grant": 20% of the answer is at least the grant, exactly.
 */
export function amountForPercentYield(target: Cents, percent: number): Cents {
  assertCents(target, 'target');
  if (target <= 0) return 0;
  if (!(percent > 0)) throw new MoneyError(`percent must be positive, got ${percent}`);
  const need = target * 100;
  let c = Math.max(0, Math.floor(need / percent));
  while (c * percent < need) c++;
  while (c > 0 && (c - 1) * percent >= need) c--;
  return c;
}

/**
 * Level payment that amortizes `principal` over `periods` at `periodicRate`
 * (a fraction per period), rounded to the cent. Zero rate divides evenly.
 */
export function annuityPayment(principal: Cents, periodicRate: number, periods: number): Cents {
  assertCents(principal, 'principal');
  if (!Number.isInteger(periods) || periods <= 0) throw new MoneyError(`periods must be a positive integer, got ${periods}`);
  if (periodicRate === 0) return roundCents(principal / periods);
  return roundCents((principal * periodicRate) / (1 - Math.pow(1 + periodicRate, -periods)));
}

/** The amount a level payment pays off over `periods`: annuityPayment the other way round. */
export function annuityPrincipal(payment: Cents, periodicRate: number, periods: number): Cents {
  assertCents(payment, 'payment');
  if (!Number.isInteger(periods) || periods <= 0) throw new MoneyError(`periods must be a positive integer, got ${periods}`);
  if (periodicRate === 0) return assertCents(payment * periods);
  return roundCents((payment * (1 - Math.pow(1 + periodicRate, -periods))) / periodicRate);
}

/** money × (numerator / denominator), rounded once. For pro-rating (e.g. monthly → per-payment). */
export function prorate(cents: Cents, numerator: number, denominator: number): Cents {
  assertCents(cents);
  if (denominator === 0) throw new MoneyError('prorate by zero');
  return roundCents((cents * numerator) / denominator);
}

/** A ratio (not money) rounded to `places` decimals, for display: 0.123456 → 0.1235 at 4 places. */
export function roundRatio(x: number, places: number): number {
  const f = 10 ** places;
  return Math.round(x * f) / f;
}
