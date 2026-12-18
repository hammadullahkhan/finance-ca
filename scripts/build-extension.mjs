// Builds the Claude Desktop extension (.mcpb) for this operating system.
//
//   npm run build:extension          -> build/finance-ca-<version>-<platform>.mcpb
//
// An .mcpb file is a zip of manifest.json, the built server and its installed
// production dependencies (https://github.com/modelcontextprotocol/mcpb).
// Offline: the dependencies are copied from this repo's node_modules, as the
// lockfile lists them. No zip library: the one the official packer brings had
// advisories with no fix, and the format needs forty lines (docs/06 §7).

import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLATFORM = process.platform;
const OUT = join(ROOT, 'build');
const STAGE = join(OUT, 'extension');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

const REPO = pkg.repository.url.replace(/^git\+/, '');

/** Which build this is, shown on the extension's page in Claude Desktop: the version alone stays the same between releases. */
function buildLabel() {
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
  try {
    const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return `${day}, commit ${git('rev-parse', '--short=7', 'HEAD')}${git('status', '--porcelain') === '' ? '' : ' with uncommitted changes'}`;
  } catch {
    return day; // not a git copy
  }
}

const manifest = {
  manifest_version: '0.3',
  name: pkg.name,
  display_name: 'Canadian Finance',
  version: pkg.version,
  description: 'Ask about your own Canadian bank statements, bills, mortgage, RRSP, TFSA, FHSA and RESP. Runs on this computer only.',
  long_description:
    'Reads the statements you download from your bank (CSV, OFX/QFX, PDF) and answers questions about spending, bills, income, ' +
    'mortgage and registered accounts. It reports numbers and gives no advice.\n\n' +
    'The server makes no network requests: your files and its database stay in the folder you choose. What Claude reads from it to ' +
    'answer you goes to Claude, like the rest of the conversation.\n\n' +
    'Put statements in the folder’s `inbox` (Documents\\finance-ca-docs\\inbox when no folder is chosen), then ask Claude to read them.\n\n' +
    'Provided as is, without warranty of any kind; you use it at your own risk. It is not financial, tax or legal advice, and its ' +
    'results can be wrong: check them against your statements and your CRA account before you act on them.\n\n' +
    `Build: ${buildLabel()}.`,
  author: { name: pkg.author },
  repository: { type: 'git', url: REPO },
  documentation: `${REPO.replace(/\.git$/, '')}#readme`,
  license: pkg.license,
  keywords: pkg.keywords,
  server: {
    type: 'node',
    entry_point: 'dist/index.js',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/dist/index.js'],
      env: { CANADIAN_FINANCE_HOME: '${user_config.data_folder}', CANADIAN_FINANCE_INBOX: '${user_config.inbox_folder}', CANADIAN_FINANCE_PROVINCE: '${user_config.province}' },
    },
  },
  // The tool list belongs to the server: clients ask it at start.
  tools_generated: true,
  compatibility: { platforms: [PLATFORM], runtimes: { node: pkg.engines.node } },
  user_config: {
    data_folder: {
      type: 'directory',
      title: 'Data folder',
      description: 'Optional. Left blank, statements go in Documents\\finance-ca-docs and the database in a local folder that OneDrive, Dropbox and iCloud do not sync. A folder you already use keeps all its data; a synced one is reported.',
      required: false,
      default: '',
    },
    inbox_folder: {
      type: 'directory',
      title: 'Inbox folder',
      description:
        'Optional. Where you put downloaded statements, T4s, receipts and bills. Left blank, it is the inbox folder inside the data folder: Documents\\finance-ca-docs\\inbox unless you chose one above. Any folder works, a synced one included; the database and exports stay where they are.',
      required: false,
      default: '',
    },
    province: {
      type: 'string',
      title: 'Province',
      description:
        'Two-letter code of the province or territory you live in (ON, BC, AB, QC...), for provincial tax and RESP grants. Left blank, Ontario is assumed and answers say so.',
      required: false,
      default: '',
    },
  },
};

/** What each package needs at run time, where its folder holds much more (SQLite's source, browser builds, other systems' binaries). */
const ONLY = {
  'better-sqlite3': (f) => /^(package\.json|LICENSE|lib\/.*)$/.test(f) || (f.startsWith('prebuilds/') && f.slice('prebuilds/'.length).startsWith(PLATFORM)),
  'pdfjs-dist': (f) => /^(package\.json|LICENSE|legacy\/build\/pdf(\.worker)?\.mjs|standard_fonts\/.*)$/.test(f),
};
/** Needed only to build better-sqlite3, or to draw PDF pages: this server reads their text. */
const SKIP = /^(node-addon-api|@napi-rs\/.*)$/;
const LICENCE = /(^|\/)(licen[sc]e|notice|copying|copyright)[^/]*$/i;
const NOT_AT_RUN_TIME = /\.(map|d\.[cm]?ts|ts|md|markdown)$|(^|\/)(test|tests|\.github)\//i;

const filesIn = (dir, base = '') =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const rel = base === '' ? e.name : `${base}/${e.name}`;
    if (!e.isDirectory()) return [rel];
    return e.name === 'node_modules' ? [] : filesIn(dir, rel);
  });

function copy(from, to, keep) {
  for (const f of filesIn(from)) {
    if (!keep(f)) continue;
    mkdirSync(dirname(join(to, f)), { recursive: true });
    cpSync(join(from, f), join(to, f));
  }
}

function stage() {
  if (!existsSync(join(ROOT, 'dist', 'index.js'))) throw new Error('dist/index.js is missing: run `npm run build:extension`, which builds first');
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(STAGE, { recursive: true });
  writeFileSync(join(STAGE, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  // The server reads its version from here. Not the whole file: scripts and dev dependencies mean nothing in a bundle.
  writeFileSync(join(STAGE, 'package.json'), `${JSON.stringify({ name: pkg.name, version: pkg.version, type: pkg.type, license: pkg.license, main: 'dist/index.js' }, null, 2)}\n`);
  for (const f of ['LICENSE', 'README.md', 'SECURITY.md']) cpSync(join(ROOT, f), join(STAGE, f));
  copy(join(ROOT, 'dist'), join(STAGE, 'dist'), (f) => !f.endsWith('.map'));

  const { packages } = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  for (const [path, info] of Object.entries(packages)) {
    if (path === '' || info.dev === true || info.devOptional === true) continue;
    const name = path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (SKIP.test(name)) continue;
    const from = join(ROOT, path);
    if (!existsSync(from)) {
      if (info.optional === true) continue;
      throw new Error(`${path} is not installed: run npm install`);
    }
    const installed = JSON.parse(readFileSync(join(from, 'package.json'), 'utf8')).version;
    if (installed !== info.version) throw new Error(`${path} is ${installed}, the lockfile says ${info.version}: run npm install`);
    const only = ONLY[name];
    copy(from, join(STAGE, path), (f) => (only ? only(f) : LICENCE.test(f) || !NOT_AT_RUN_TIME.test(f)));
  }
}

/** A zip with every file deflated; names are UTF-8 with forward slashes. Fixed dates, so the same input gives the same bytes. */
function zip(dir) {
  const DATE = 0x0021; // 1980-01-01, the first day the format has
  const UTF8 = 0x0800;
  const local = [];
  const central = [];
  let offset = 0;
  for (const name of filesWithModules(dir).sort()) {
    const data = readFileSync(join(dir, name));
    const body = deflateRawSync(data, { level: 9 });
    const path = Buffer.from(name, 'utf8');
    // Shared by the local and the central header: version, flags, method 8 (deflate), time, date, crc, sizes, name length, extra.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(UTF8, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt16LE(DATE, 8);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(body.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(path.length, 22);
    const head = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), common, path]);
    const tail = Buffer.alloc(14); // comment length, disk, attributes
    tail.writeUInt32LE(offset, 10);
    local.push(head, body);
    central.push(Buffer.concat([Buffer.from('PK\x01\x02', 'latin1'), Buffer.from([20, 0]), common, tail, path]));
    offset += head.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(central.length, 4);
  end.writeUInt16LE(central.length, 6);
  end.writeUInt32LE(directory.length, 8);
  end.writeUInt32LE(offset, 12);
  return { bytes: Buffer.concat([...local, directory, Buffer.from('PK\x05\x06', 'latin1'), end]), count: central.length };
}

const filesWithModules = (dir, base = '') =>
  readdirSync(join(dir, base), { withFileTypes: true }).flatMap((e) => {
    const rel = base === '' ? e.name : `${base}/${e.name}`;
    return e.isDirectory() ? filesWithModules(dir, rel) : [rel];
  });

stage();
const { bytes, count } = zip(STAGE);
const file = join(OUT, `${pkg.name}-${pkg.version}-${PLATFORM}.mcpb`);
writeFileSync(file, bytes);
console.log(`${file}\n${count} files, ${(bytes.length / 1024 / 1024).toFixed(1)} MB`);
