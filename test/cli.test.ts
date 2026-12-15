import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCli, USAGE } from '../src/cli.js';

const cwd = resolve('/work');

describe('command line', () => {
  it('--home wins over the environment; with neither, no folder is chosen and the defaults apply', () => {
    expect(parseCli(['--home', 'fin'], { CANADIAN_FINANCE_HOME: '/env' }, cwd)).toEqual({ kind: 'run', home: resolve(cwd, 'fin') });
    expect(parseCli(['--home=fin'], {}, cwd)).toEqual({ kind: 'run', home: resolve(cwd, 'fin') });
    expect(parseCli([], { CANADIAN_FINANCE_HOME: resolve('/env') }, cwd)).toEqual({ kind: 'run', home: resolve('/env') });
    // Not the current directory: an MCP client starts the server in a folder of its own choosing.
    expect(parseCli([], {}, cwd)).toEqual({ kind: 'run', home: null });
    // The extension and the plugin pass a folder left blank as empty, or as their own unfilled placeholder.
    for (const blank of ['', '  ', '${user_config.data_folder}']) expect(parseCli([], { CANADIAN_FINANCE_HOME: blank }, cwd)).toEqual({ kind: 'run', home: null });
  });

  it('help and version', () => {
    for (const a of ['--help', '-h']) expect(parseCli([a], {}, cwd)).toEqual({ kind: 'help' });
    for (const a of ['--version', '-v']) expect(parseCli([a], {}, cwd)).toEqual({ kind: 'version' });
    expect(USAGE).toMatch(/--home <dir>/);
  });

  it.each([[['--hmoe', 'fin']], [['fin']], [['--home']], [['--home', '']], [['-x']]])('refuses %j rather than guessing a folder', (args) => {
    expect(parseCli(args, {}, cwd).kind).toBe('error');
  });
});
