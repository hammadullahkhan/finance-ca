/** Mistakes made while setting the server up: each used to fail obscurely, or to look like an empty inbox. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { parseCli } from '../src/cli.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { showPath } from '../src/show-path.js';
import { createHarness } from './helpers/harness.js';

const locked = vi.hoisted(() => ({ name: '' }));
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  const readFileSync = ((p: string, ...rest: []) => {
    if (locked.name !== '' && String(p).endsWith(locked.name)) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    return fs.readFileSync(p, ...rest);
  }) as typeof fs.readFileSync;
  return { ...fs, readFileSync, default: { ...fs, readFileSync } };
});

const cwd = resolve('/work');
const homeWith = (bytes: Buffer): string => {
  const home = mkdtempSync(join(tmpdir(), 'mcf-setup-'));
  mkdirSync(join(home, 'config'));
  writeFileSync(join(home, 'config', 'settings.json'), bytes);
  return home;
};

describe('the data folder', () => {
  it('a leading ~ is the home folder, in --home, the environment and the settings', () => {
    expect(parseCli(['--home', '~/finance'], {}, cwd)).toEqual({ kind: 'run', home: join(homedir(), 'finance') });
    expect(parseCli(['--home', '~'], {}, cwd)).toEqual({ kind: 'run', home: homedir() });
    expect(parseCli([], { CANADIAN_FINANCE_HOME: '~/finance' }, cwd)).toEqual({ kind: 'run', home: join(homedir(), 'finance') });
    // "~name" is an ordinary folder name here.
    expect(parseCli(['--home', '~old'], {}, cwd)).toEqual({ kind: 'run', home: resolve(cwd, '~old') });
    expect(loadConfig(homeWith(Buffer.from('{"statements_dir":"~/bank"}'))).statementsDir).toBe(join(homedir(), 'bank'));
  });
  it.each(['%USERPROFILE%\\finance', '$HOME/finance', '${HOME}/finance'])('refuses the unexpanded variable in %s', (home) => {
    expect(parseCli(['--home', home], {}, cwd)).toMatchObject({ kind: 'error', message: expect.stringContaining('full path') as unknown });
  });
});

describe('config/settings.json', () => {
  const text = '{"province":"BC"}';
  it.each([
    ['a UTF-8 byte order mark', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)])],
    ['UTF-16', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')])],
  ])('saved with %s is read', (_n, bytes) => {
    expect(loadConfig(homeWith(bytes)).settings.province).toBe('BC');
  });
  it('sensitive_categories ignores case, and an unknown name is a settings error that lists the names', async () => {
    const h = await createHarness({ sensitive_categories: ['pharmacy'] });
    expect(h.ctx.db.prepare(`SELECT name FROM categories WHERE is_sensitive = 1`).pluck().all()).toEqual(['Pharmacy']);
    const err = await createHarness({ sensitive_categories: ['Pharmcy'] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(/Pharmcy.*Pharmacy/);
  });
});

describe('the inbox', () => {
  type Pending = { inbox_problem: string | null; pending: { path: string; unreadable?: boolean }[] };
  it('that does not exist is not reported as nothing pending', async () => {
    const h = await createHarness();
    expect(((await h.call('list_pending_statements')) as Pending).inbox_problem).toMatch(/does not exist/);
    h.putStatement('inbox/a.csv', '11/03/2026,SAMPLE,1.00,,99.00\n');
    expect(await h.call('list_pending_statements')).toMatchObject({ inbox_problem: null, pending_total: 1 });
  });
  it('is made for a new data folder, and its place is given without the name of the home folder', async () => {
    const home = mkdtempSync(join(tmpdir(), 'mcf-new-'));
    createApp(home).db.close();
    const inbox = join(home, 'inbox');
    expect(existsSync(inbox)).toBe(true);
    // Gone later, beside a database that has data: left missing, so it is reported.
    rmSync(inbox, { recursive: true });
    createApp(home).db.close();
    expect(existsSync(inbox)).toBe(false);

    const h = await createHarness();
    const r = (await h.call('list_pending_statements')) as { inbox_folder: string };
    expect(r.inbox_folder).toBe(showPath(join(h.home, 'inbox')));
  });
  it('in a folder set up before it moved up stays at statements/inbox, rather than an empty new inbox', () => {
    const home = mkdtempSync(join(tmpdir(), 'mcf-old-'));
    mkdirSync(join(home, 'statements', 'inbox'), { recursive: true });
    const app = createApp(home);
    expect(app.config.inboxDir).toBe(join(home, 'statements', 'inbox'));
    expect(app.config.statementsDir).toBe(join(home, 'statements'));
    app.db.close();
    expect(existsSync(join(home, 'inbox'))).toBe(false);
    // Once the new inbox exists, it is the one used.
    mkdirSync(join(home, 'inbox'));
    const again = createApp(home);
    expect(again.config.inboxDir).toBe(join(home, 'inbox'));
    again.db.close();
  });
  it('outside the data folder is not made', () => {
    const home = mkdtempSync(join(tmpdir(), 'mcf-new-'));
    const elsewhere = join(mkdtempSync(join(tmpdir(), 'mcf-else-')), 'inbox');
    mkdirSync(join(home, 'config'));
    writeFileSync(join(home, 'config', 'settings.json'), JSON.stringify({ inbox_dir: elsewhere }));
    createApp(home).db.close();
    expect(existsSync(elsewhere)).toBe(false);
  });
  it.each([
    ['C:\\Users\\sam', 'win32', 'c:\\users\\Sam\\finance and C:\\Users\\samantha\\x', '%USERPROFILE%\\finance and C:\\Users\\samantha\\x'],
    ['/Users/sam', 'darwin', '/Users/sam/finance, /Users/sam', '~/finance, ~'],
    ['/home/sam', 'linux', '/home/sam-old/f', '/home/sam-old/f'],
    ['C:\\Users\\sam', 'win32', 'D:\\finance', 'D:\\finance'],
  ] as const)('home %s on %s: %s', (own, platform, text, shown) => {
    expect(showPath(text, own, platform)).toBe(shown);
  });
  it('outside statements_dir is named, since its files would be refused', async () => {
    const h = await createHarness({ inbox_dir: './downloads' });
    mkdirSync(join(h.home, 'downloads'));
    expect(((await h.call('list_pending_statements')) as Pending).inbox_problem).toMatch(/outside statements_dir/);
  });
  it('one locked file does not hide the others', async () => {
    const h = await createHarness();
    h.putStatement('inbox/a.csv', '11/03/2026,SAMPLE,1.00,,99.00\n');
    h.putStatement('inbox/locked.csv', '11/04/2026,SAMPLE,1.00,,98.00\n');
    locked.name = 'locked.csv';
    try {
      const r = (await h.call('list_pending_statements')) as Pending;
      expect(r.pending.map((p) => [p.path, p.unreadable ?? false])).toEqual([['inbox/a.csv', false], ['inbox/locked.csv', true]]);
      expect(await h.callError('ingest_statement', { path: 'inbox/locked.csv' })).toMatch(/locked\.csv.*(another program|could not be opened)/);
    } finally {
      locked.name = '';
    }
  });
});
