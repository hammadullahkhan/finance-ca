/**
 * list_pending_statements reads only statement file types, lists at most
 * `limit`, and does not follow links out of the inbox.
 */
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

type Pending = { pending: { path: string }[]; pending_total: number; truncated: boolean; other_files_count: number; walk_stopped_early: boolean };

describe('list_pending_statements', () => {
  it('counts files that are not statements without listing them', async () => {
    const h = await createHarness();
    const inbox = join(h.home, 'statements', 'inbox');
    mkdirSync(inbox, { recursive: true });
    writeFileSync(join(inbox, 'td.csv'), readFileSync('test/fixtures/td-chequing-csv/typical.csv'));
    writeFileSync(join(inbox, 'photo.jpg'), Buffer.alloc(1000));
    writeFileSync(join(inbox, 'notes.docx'), 'x');
    const r = (await h.call('list_pending_statements')) as Pending;
    expect(r.pending.map((p) => p.path)).toEqual(['statements/inbox/td.csv']);
    expect(r).toMatchObject({ pending_total: 1, truncated: false, other_files_count: 2, walk_stopped_early: false });
  });

  it('lists at most limit, sorted by path, and says it cut the list', async () => {
    const h = await createHarness();
    const inbox = join(h.home, 'statements', 'inbox');
    mkdirSync(inbox, { recursive: true });
    for (let i = 0; i < 5; i++) writeFileSync(join(inbox, `f${String(i)}.csv`), `11/0${String(i + 1)}/2026,X${String(i)},1.00,,9${String(i)}.00\n`);
    const r = (await h.call('list_pending_statements', { limit: 2 })) as Pending;
    expect(r.pending.map((p) => p.path)).toEqual(['statements/inbox/f0.csv', 'statements/inbox/f1.csv']);
    expect(r).toMatchObject({ pending_total: 5, truncated: true });
  });

  it('does not follow a junction out of the inbox', async () => {
    const h = await createHarness();
    const inbox = join(h.home, 'statements', 'inbox');
    mkdirSync(inbox, { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), 'mcf-outside-'));
    writeFileSync(join(outside, 'secret.csv'), '11/03/2026,SECRET,1.00,,99.00\n');
    symlinkSync(outside, join(inbox, 'linked'), 'junction');
    const r = (await h.call('list_pending_statements')) as Pending;
    expect(r.pending).toEqual([]);
  });
});
