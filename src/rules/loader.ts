/**
 * Loads and validates `src/rules/data/*.json` (doc 05 §1). A malformed file is
 * not used, but it is reported in every rules tool's output; an unverified or
 * projected file is used and its status is reported, so stale or unconfirmed
 * figures are always visible.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RulesDataSchema, type RulesData } from './schema.js';

export interface RulesProblem {
  file: string;
  error: string;
}

export interface RulesRegistry {
  get(taxYear: number): RulesData | undefined;
  years(): number[];
  problems: readonly RulesProblem[];
}

/** Default location: next to this module (the build copies the data files). */
export const DEFAULT_RULES_DIR = fileURLToPath(new URL('./data/', import.meta.url));

export function loadRules(dir: string = DEFAULT_RULES_DIR): RulesRegistry {
  const byYear = new Map<number, RulesData>();
  const problems: RulesProblem[] = [];
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : [];
  for (const file of files) {
    try {
      const parsed = RulesDataSchema.safeParse(JSON.parse(readFileSync(join(dir, file), 'utf8')));
      if (!parsed.success) {
        problems.push({ file, error: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
        continue;
      }
      if (file !== `${parsed.data.tax_year}.json`) {
        problems.push({ file, error: `file name does not match tax_year ${parsed.data.tax_year}` });
        continue;
      }
      byYear.set(parsed.data.tax_year, parsed.data);
    } catch (err) {
      problems.push({ file, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return {
    get: (y) => byYear.get(y),
    years: () => [...byYear.keys()].sort((a, b) => a - b),
    problems,
  };
}

/** The four provenance fields every rules response carries (doc 02 §F). */
export interface RulesMeta {
  rules_data_tax_year: number;
  rules_data_version: string | null;
  rules_data_status: RulesData['status'] | 'missing';
  rules_data_retrieved_on: string | null;
  rules_data_problems: readonly RulesProblem[];
  rules_data_note: string | null;
}

export function rulesMeta(registry: RulesRegistry, taxYear: number): RulesMeta {
  const d = registry.get(taxYear);
  const note =
    d === undefined
      ? `No rules data for ${taxYear} (available: ${registry.years().join(', ') || 'none'}). Figures that depend on it are null.`
      : d.status === 'verified'
        ? null
        : `Rules data for ${taxYear} is ${d.status}: its figures are not confirmed against CRA sources.`;
  return {
    rules_data_tax_year: taxYear,
    rules_data_version: d?.data_version ?? null,
    rules_data_status: d?.status ?? 'missing',
    rules_data_retrieved_on: d?.retrieved_on ?? null,
    rules_data_problems: registry.problems,
    rules_data_note: note,
  };
}
