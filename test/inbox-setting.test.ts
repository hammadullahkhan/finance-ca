/**
 * The Inbox folder setting (CANADIAN_FINANCE_INBOX): downloads are read from a folder the user picks, while the
 * database and exports stay in the data folder. Paths in tool input and output are relative to the folder holding
 * that inbox ("Finance inbox/a.csv"), never "../../".
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { ConfigError, INBOX_ENV, loadConfig } from '../src/config.js';
import { defaultFilesFolder, documentsFolder } from '../src/default-folders.js';
import { createHarness } from './helpers/harness.js';

const tmp = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('where the inbox is', () => {
  it('a chosen folder is the inbox and the statements folder; the database stays in the data folder', () => {
    const home = tmp('mcf-inbox-home-');
    const inbox = join(tmp('mcf-inbox-'), 'Finance inbox');
    const c = loadConfig(home, { [INBOX_ENV]: inbox });
    expect([c.inboxDir, c.statementsDir, c.pathsBase]).toEqual([inbox, inbox, dirname(inbox)]);
    expect(c.dbPath).toBe(join(home, 'data', 'finance.db'));
    expect(c.filesDir).toBe(home);
  });

  it('blank, or a placeholder the client left unfilled, means the inbox in the data folder', () => {
    const home = tmp('mcf-inbox-home-');
    for (const v of ['', '  ', '${user_config.inbox_folder}']) {
      const c = loadConfig(home, { [INBOX_ENV]: v });
      expect([c.inboxDir, c.pathsBase]).toEqual([join(home, 'inbox'), home]);
    }
  });

  it('wins over the settings file', () => {
    const home = tmp('mcf-inbox-home-');
    mkdirSync(join(home, 'config'));
    writeFileSync(join(home, 'config', 'settings.json'), JSON.stringify({ inbox_dir: './elsewhere', statements_dir: './elsewhere' }));
    const inbox = tmp('mcf-inbox-');
    expect(loadConfig(home, { [INBOX_ENV]: inbox }).inboxDir).toBe(inbox);
  });

  it("the extension's prefilled Documents inbox is the default: used with no data folder, set aside for a chosen one", () => {
    const home = tmp('mcf-inbox-home-');
    const env = { [INBOX_ENV]: join(defaultFilesFolder(documentsFolder({})), 'inbox') };
    // No data folder: home is the app folder and the files are in Documents/finance-ca, so the field changes nothing.
    const files = defaultFilesFolder(documentsFolder({}));
    const none = loadConfig(home, env, files);
    expect([none.inboxDir, none.pathsBase]).toEqual([join(files, 'inbox'), files]);
    // A data folder chosen and the field left as it was: that folder's own inbox.
    const chosen = loadConfig(home, env);
    expect([chosen.inboxDir, chosen.pathsBase, chosen.inboxChosen]).toEqual([join(home, 'inbox'), home, false]);
    // A client that passes the default on without filling in ${DOCUMENTS}: the same Documents inbox, not a refusal to start.
    const unfilled = loadConfig(home, { [INBOX_ENV]: '${DOCUMENTS}/finance-ca/inbox' }, files);
    expect(unfilled.inboxDir).toBe(join(files, 'inbox'));
  });

  it('a chosen inbox that does not exist yet is made on first start', () => {
    const home = tmp('mcf-inbox-home-');
    const inbox = join(tmp('mcf-inbox-'), 'not yet', 'inbox');
    vi.stubEnv(INBOX_ENV, inbox);
    const ctx = createApp(home);
    ctx.db.close();
    expect(existsSync(inbox)).toBe(true);
  });

  it('refuses a relative path or an unexpanded variable, naming the setting', () => {
    const home = tmp('mcf-inbox-home-');
    for (const v of ['inbox', '%USERPROFILE%\\Finance', '$HOME/finance']) {
      expect(() => loadConfig(home, { [INBOX_ENV]: v })).toThrow(ConfigError);
      expect(() => loadConfig(home, { [INBOX_ENV]: v })).toThrow(/Inbox folder setting \(CANADIAN_FINANCE_INBOX\).*full path/);
    }
  });
});

it('files in the chosen inbox are listed and ingested with paths from its parent folder; files elsewhere are refused', async () => {
  const inbox = join(tmp('mcf-inbox-'), 'Finance inbox');
  mkdirSync(join(inbox, '2026'), { recursive: true });
  writeFileSync(join(inbox, '2026', 'a.csv'), '11/02/2026,FAKE SHOP,5.00,,95.00\n');
  vi.stubEnv(INBOX_ENV, inbox);
  const h = await createHarness();
  const listed = (await h.call('list_pending_statements')) as { pending: { path: string }[] };
  expect(listed.pending.map((p) => p.path)).toEqual(['Finance inbox/2026/a.csv']);
  expect(await h.call('ingest_statement', { path: 'Finance inbox/2026/a.csv', bank: 'TD', format: 'chequing_csv' })).toMatchObject({ status: 'ok' });
  expect(await h.callError('ingest_statement', { path: h.putStatement('inbox/b.csv', 'x'), bank: 'TD', format: 'chequing_csv' })).toMatch(/outside the statements directory/);
});
