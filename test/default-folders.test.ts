/**
 * With no data folder chosen, statements and exports go in Documents/finance-ca, where people look for them, and the
 * database in a local application folder: sync services (OneDrive, Dropbox, iCloud) can damage a database they copy
 * mid-write and put every transaction in the cloud. Windows often keeps Documents in OneDrive, under a name in the
 * user's language, so it is read from the registry rather than guessed. A chosen folder that is synced is reported.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { defaultFilesFolder, defaultHome, documentsFolder, parseRegPersonal, syncedBy, syncWarning } from '../src/default-folders.js';
import { createServer } from '../src/server/register.js';

describe('default folders', () => {
  it('keep the database in a local, unsynced folder on each system', () => {
    // Not %LOCALAPPDATA% on Windows: a packaged app's children have AppData writes redirected into the package.
    expect(defaultHome({ LOCALAPPDATA: 'C:\\Users\\sam\\AppData\\Local' }, 'win32', 'C:\\Users\\sam')).toBe(join('C:\\Users\\sam', '.finance-ca'));
    expect(defaultHome({}, 'darwin', '/Users/sam')).toBe(join('/Users/sam', 'Library', 'Application Support', 'finance-ca'));
    expect(defaultHome({}, 'linux', '/home/sam')).toBe(join('/home/sam', '.local', 'share', 'finance-ca'));
    expect(defaultHome({ XDG_DATA_HOME: '/data/sam' }, 'linux', '/home/sam')).toBe(join('/data/sam', 'finance-ca'));
  });

  it("read Windows' Documents folder as the registry has it, OneDrive and language included", () => {
    const out = '\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders\r\n    Personal    REG_EXPAND_SZ    %USERPROFILE%\\OneDrive\\Documentos\r\n\r\n';
    expect(parseRegPersonal(out, { USERPROFILE: 'C:\\Users\\sam' })).toBe('C:\\Users\\sam\\OneDrive\\Documentos');
    expect(parseRegPersonal(out, { userprofile: 'C:\\Users\\sam' })).toBe('C:\\Users\\sam\\OneDrive\\Documentos');
    // A variable not set, or no value: unknown, so the caller falls back to <home>/Documents.
    expect(parseRegPersonal(out, {})).toBeNull();
    expect(parseRegPersonal('ERROR: The system was unable to find the specified registry key or value.', {})).toBeNull();
    expect(parseRegPersonal('    Personal    REG_SZ    D:\\Docs\r\n', {})).toBe('D:\\Docs');
  });

  it('read the XDG Documents folder on Linux, in the user language', () => {
    const home = mkdtempSync(join(tmpdir(), 'fca-xdg-'));
    mkdirSync(join(home, '.config'));
    writeFileSync(join(home, '.config', 'user-dirs.dirs'), 'XDG_DESKTOP_DIR="$HOME/Bureau"\nXDG_DOCUMENTS_DIR="$HOME/Documents personnels"\n');
    expect(documentsFolder({}, 'linux', home)).toBe(`${home}/Documents personnels`);
    expect(documentsFolder({}, 'linux', join(home, 'nobody'))).toBe(join(home, 'nobody', 'Documents'));
    expect(defaultFilesFolder('/Users/sam/Documents')).toBe(join('/Users/sam/Documents', 'finance-ca'));
  });

  it.runIf(process.platform === 'win32')('find this computer’s Documents folder (read only)', () => {
    const docs = documentsFolder();
    expect(isAbsolute(docs)).toBe(true);
    expect(existsSync(docs)).toBe(true);
  });
});

describe('sync detection', () => {
  it.each([
    ['C:\\Users\\sam\\OneDrive\\Documents\\finance', 'OneDrive'],
    ['C:\\Users\\sam\\OneDrive - Contoso Ltd\\finance', 'OneDrive'],
    ['/Users/sam/Library/CloudStorage/OneDrive-Personal/finance', 'OneDrive'],
    ['C:\\Users\\sam\\Dropbox\\finance', 'Dropbox'],
    ['C:\\Users\\sam\\Dropbox (Personal)\\finance', 'Dropbox'],
    ['/Users/sam/Library/Mobile Documents/com~apple~CloudDocs/finance', 'iCloud'],
    ['C:\\Users\\sam\\iCloudDrive\\finance', 'iCloud'],
    ['G:\\My Drive\\finance', 'Google Drive'],
    ['/Users/sam/Library/CloudStorage/GoogleDrive-sam@example.com/My Drive/finance', 'Google Drive'],
  ])('%s is synced by %s', (path, service) => {
    expect(syncedBy(path, {})).toBe(service);
  });

  it('knows a business OneDrive by the folder Windows names, whatever it is called', () => {
    expect(syncedBy('D:\\Work Files\\finance', { OneDriveCommercial: 'D:\\Work Files' })).toBe('OneDrive');
    expect(syncedBy('D:\\Work Files Old\\finance', { OneDriveCommercial: 'D:\\Work Files' })).toBeNull();
  });

  it('leaves local folders alone, including ones that only contain a service name', () => {
    for (const p of ['C:\\Users\\sam\\AppData\\Local\\finance-ca', '/home/sam/finance', 'C:\\Users\\sam\\OneDriveNotes\\finance', '/Users/sam/Dropboxes']) {
      expect(syncedBy(p, {}), p).toBeNull();
    }
    expect(syncWarning('C:\\finance\\data', {})).toBeNull();
    expect(syncWarning('C:\\Users\\sam\\OneDrive\\finance\\data', {})).toMatch(/^the database is in a folder OneDrive syncs \(finance\/data\)\. .*can damage it/);
  });
});

async function connect(home: string, filesDir?: string): Promise<{ call: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>; close: () => void }> {
  const ctx = createApp(home, { clock: () => '2026-12-10T00:00:00.000Z', ...(filesDir === undefined ? {} : { filesDir }) });
  const client = new Client({ name: 'test', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([createServer(ctx).connect(b), client.connect(a)]);
  return {
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: args });
      const text = (r.content as { text: string }[])[0]?.text ?? '';
      if (r.isError === true) throw new Error(text);
      return JSON.parse(text) as Record<string, unknown>;
    },
    close: () => ctx.db.close(),
  };
}

describe('statements in one folder, the database in another', () => {
  it('reads the inbox and writes exports in the files folder; the database stays in home', async () => {
    const root = mkdtempSync(join(tmpdir(), 'fca-split-'));
    const home = join(root, 'AppData', 'finance-ca');
    const files = join(root, 'Documents', 'finance-ca');
    const s = await connect(home, files);
    // First start makes the inbox in the files folder, and nothing for statements in home.
    expect(existsSync(join(files, 'statements', 'inbox'))).toBe(true);
    expect(existsSync(join(home, 'data', 'finance.db'))).toBe(true);
    expect(existsSync(join(home, 'statements'))).toBe(false);

    writeFileSync(join(files, 'statements', 'inbox', 'td.csv'), '11/03/2026,FAKE GROCER,40.00,,960.00\n11/05/2026,SAMPLE BISTRO,25.00,,935.00\n');
    const pending = (await s.call('list_pending_statements')) as { pending: { path: string }[]; storage_warning?: string };
    expect(pending.pending.map((p) => p.path)).toEqual(['statements/inbox/td.csv']);
    expect(pending).not.toHaveProperty('storage_warning');
    const r = (await s.call('ingest_statement', { path: 'statements/inbox/td.csv', bank: 'TD', format: 'chequing_csv' })) as { status: string };
    expect(r.status).toBe('ok');
    const x = (await s.call('export_transactions', {})) as { file: string };
    expect(x.file).toMatch(/exports[\\/]transactions-2026-12-10\.csv$/);
    expect(readdirSync(join(files, 'exports'))).toEqual(['transactions-2026-12-10.csv']);
    expect(existsSync(join(home, 'exports'))).toBe(false);
    s.close();
  });

  it('a chosen data folder keeps everything in it, as before', async () => {
    const home = mkdtempSync(join(tmpdir(), 'fca-one-'));
    const s = await connect(home);
    expect(existsSync(join(home, 'statements', 'inbox'))).toBe(true);
    expect(existsSync(join(home, 'data', 'finance.db'))).toBe(true);
    s.close();
  });

  it('a synced data folder is reported where the model looks first', async () => {
    const home = join(mkdtempSync(join(tmpdir(), 'fca-sync-')), 'OneDrive', 'finance');
    const s = await connect(home);
    const accounts = await s.call('list_accounts');
    expect(accounts['storage_warning']).toMatch(/OneDrive syncs .*can damage it/);
    expect((await s.call('list_pending_statements'))['storage_warning']).toBe(accounts['storage_warning']);
    s.close();
  });
});
