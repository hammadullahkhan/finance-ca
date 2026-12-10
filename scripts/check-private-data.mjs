#!/usr/bin/env node
// Blocks private financial data from entering git. See docs/06 §4.1 and §5.
//
//   node scripts/check-private-data.mjs          check staged files (pre-commit hook)
//   node scripts/check-private-data.mjs --all    check every tracked file (CI)
//
// Two checks:
//   1. Path: data/statement/config/env files are blocked anywhere except
//      test/fixtures/** (fixtures) and config/*.example.json.
//   2. Content: text fixtures under test/fixtures/ must not contain anything
//      shaped like a full account number, card number or SIN.
// Zero dependencies on purpose: this script guards the repo before
// `npm install` has ever run.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const all = process.argv.includes('--all');

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const files = (all
  ? git('ls-files', '-z')
  : git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'))
  .split('\0')
  .filter(Boolean)
  .map((f) => f.replace(/\\/g, '/'));

const FIXTURES = 'test/fixtures/';
const BLOCKED_DIRS = /(^|\/)(data|statements|inbox)\//;
// Public rules data (CLAUDE.md rule 6): JSON and the README only, in exactly this folder.
const RULES_DATA = /^src\/rules\/data\/([^/]+\.json|README\.md)$/;
const BLOCKED_EXT = /\.(db|sqlite|sqlite3|pdf|csv|ofx|qfx)$/i;
const ENV_FILE = /(^|\/)\.env(\.[^/]+)?$/;
const ENV_EXAMPLE = /(^|\/)\.env\.example$/;
const CONFIG = /^config\//;
const CONFIG_EXAMPLE = /^config\/[^/]+\.example\.json$/;

// Content patterns for text fixtures. Synthetic fixtures use mask 0000 and
// small amounts, so none of these should ever match.
const TEXT_FIXTURE = /\.(csv|ofx|qfx|txt)$/i;
const CONTENT_PATTERNS = [
  { name: 'card number', re: /\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{1,7}\b|\b\d{13,19}\b/ },
  { name: 'SIN', re: /\b\d{3}[ -]\d{3}[ -]\d{3}\b|\b\d{9}\b/ },
  { name: 'account number (7+ digits)', re: /\b\d{7,}\b/ },
];

const problems = [];

for (const f of files) {
  const inFixtures = f.startsWith(FIXTURES);

  if (!inFixtures) {
    if (BLOCKED_DIRS.test(f) && !RULES_DATA.test(f)) problems.push(`${f}: private data directory`);
    else if (BLOCKED_EXT.test(f)) problems.push(`${f}: statement/database file outside ${FIXTURES}`);
    else if (ENV_FILE.test(f) && !ENV_EXAMPLE.test(f)) problems.push(`${f}: env file`);
    else if (CONFIG.test(f) && !CONFIG_EXAMPLE.test(f)) problems.push(`${f}: user config (only config/*.example.json may be committed)`);
    continue;
  }

  if (/\.pdf$/i.test(f)) {
    console.warn(`check-private-data: ${f} is a PDF; its content cannot be scanned. Confirm it is synthetic.`);
    continue;
  }
  if (!TEXT_FIXTURE.test(f)) continue;

  // Staged mode reads the index (what will be committed), not the working tree.
  const content = all ? readFileSync(f, 'utf8') : git('show', `:${f}`);
  // OFX dates (<DTPOSTED>20261101120000[-5:EST]) are long digit runs by design: blank them before scanning.
  const scanned = /\.(ofx|qfx)$/i.test(f) ? content.replace(/(<DT[A-Z]*>)\d{8,14}(\.\d+)?(\[[^\]]*\])?/gi, '$1') : content;
  // Compact YYYYMMDD dates (BMO CSV) are 8 digits by design; a valid 20xx/19xx date is not an account number.
  const dated = scanned.replace(/\b(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\b/g, 'DATE');
  dated.split(/\r?\n/).forEach((line, i) => {
    for (const { name, re } of CONTENT_PATTERNS) {
      if (re.test(line)) {
        problems.push(`${f}:${i + 1}: looks like: ${name}`);
        break;
      }
    }
  });
}

if (problems.length > 0) {
  console.error('\nBLOCKED: possible private financial data.\n');
  for (const p of problems) console.error(`  ${p}`);
  console.error('\nReal statements must never be committed. Fixtures must be synthetic (docs/06 §5).\n');
  process.exit(1);
}
