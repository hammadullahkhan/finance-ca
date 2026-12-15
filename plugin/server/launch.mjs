// Starts the finance-ca MCP server for the plugin.
//
// The plugin holds no server code: on first start this installs the server version named in plugin.json from npm
// into the plugin's data folder (CLAUDE_PLUGIN_DATA, kept across plugin updates), then runs it in this process. Later
// starts make no network request. The server itself never opens a socket (doc 06).
//
// stdout is the MCP channel: everything else goes to stderr.
//
// FINANCE_CA_SERVER, the path of a built dist/index.js, runs that copy instead (for testing a checkout).
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(join(here, '..', '.claude-plugin', 'plugin.json'), 'utf8'));
const fail = (message) => {
  process.stderr.write(`finance-ca plugin: ${message}\n`);
  process.exit(1);
};

/** The server's entry file, installing it first if this version is not there yet. */
function serverEntry() {
  const override = process.env.FINANCE_CA_SERVER;
  if (override) return override;
  const data = process.env.CLAUDE_PLUGIN_DATA;
  if (!data) fail('CLAUDE_PLUGIN_DATA is not set; start the server through Claude Code, or set FINANCE_CA_SERVER.');
  const dir = join(data, `server-${version}`);
  const entry = join(dir, 'node_modules', 'finance-ca', 'dist', 'index.js');
  if (existsSync(entry)) return entry;

  // Install beside the final folder and move it into place, so an interrupted install is never used.
  const staging = `${dir}.installing-${process.pid}`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  writeFileSync(join(staging, 'package.json'), '{ "private": true }\n');
  process.stderr.write(`finance-ca plugin: installing server ${version} (first start only)\n`);
  // --ignore-scripts: the SQLite module ships a ready-made binary, and no install script of any package runs.
  const r = spawnSync('npm', ['install', `finance-ca@${version}`, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: staging,
    stdio: ['ignore', process.stderr, process.stderr],
    shell: process.platform === 'win32', // npm is npm.cmd there; every argument above is free of spaces and quotes
  });
  if (r.status !== 0) {
    rmSync(staging, { recursive: true, force: true });
    fail(`installing finance-ca@${version} from npm failed (${r.error?.message ?? `exit code ${r.status}`}). Check the internet connection and that Node.js 22.13 or later and npm are installed, then restart.`);
  }
  try {
    renameSync(staging, dir);
  } catch {
    // Another start finished first: use its copy.
    rmSync(staging, { recursive: true, force: true });
  }
  if (!existsSync(entry)) fail(`the server was installed but ${entry} is missing`);
  return entry;
}

await import(pathToFileURL(serverEntry()).href);
