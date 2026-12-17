/**
 * A statement as a photo, a screenshot or a scanned PDF: the server has no OCR, so the assistant reads it and passes the
 * figures as transcription. The server stores them only when opening + rows = closing to the cent (doc 04 §3.3).
 */
import { describe, expect, it } from 'vitest';
import { createHarness } from './helpers/harness.js';

/** Bytes of a picture: the server never decodes them, it only hashes them. */
const PICTURE = Buffer.from('synthetic picture bytes, page 1');
const PICTURE_2 = Buffer.from('synthetic picture bytes, page 2');

const chequing = (): Record<string, unknown> => ({
  kind: 'chequing',
  bank: 'RBC',
  account_last4: '1234',
  period: { from: '2026-10-01', to: '2026-10-31' },
  opening_balance_cents: 150000,
  closing_balance_cents: 296525,
  rows: [
    { date: '2026-10-03', description: 'PAYROLL DEPOSIT', amount_cents: 250000 },
    { date: '2026-10-07', description: 'GROCERY STORE 12', amount_cents: -8475 },
    { date: '2026-10-15', description: 'HYDRO BILL PAYMENT', amount_cents: -15000 },
    { date: '2026-10-28', description: 'RENT PAYMENT', amount_cents: -80000 },
  ],
});

interface Ok {
  status: string;
  batch_id: string;
  account_id: string;
  transactions_inserted: number;
  balance_reconciles: boolean;
  warnings: { code: string }[];
}

describe('ingest_statement transcription', () => {
  it('stores a reading that adds up, says it came from a picture, and the picture leaves the inbox list', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/rbc-oct.jpg', PICTURE);
    const listed = (await h.call('list_pending_statements')) as { pending: { path: string; needs_reading?: boolean }[] };
    expect(listed.pending).toEqual([expect.objectContaining({ path, needs_reading: true })]);

    const r = (await h.call('ingest_statement', { transcription: { ...chequing(), pages: [path] } })) as Ok;
    expect(r.status).toBe('ok');
    expect(r.account_id).toBe('rbc-chequing-1234');
    expect(r.transactions_inserted).toBe(4);
    expect(r.balance_reconciles).toBe(true);
    expect(r.warnings.map((w) => w.code)).toContain('transcribed_from_image');

    const report = (await h.call('get_ingest_report', { batch_id: r.batch_id })) as { parser_id: string; source_path: string };
    expect(report.parser_id).toBe('transcribed-image@1');
    expect(report.source_path).toContain('rbc-oct.jpg');
    expect(((await h.call('list_pending_statements')) as { pending: unknown[] }).pending).toEqual([]);

    // The same picture again: nothing new.
    const again = (await h.call('ingest_statement', { transcription: { ...chequing(), pages: [path] } })) as { status: string };
    expect(again.status).toBe('already_ingested');
  });

  it('refuses figures that do not add up, says by how much, and stores nothing', async () => {
    const h = await createHarness();
    const t = chequing();
    t['closing_balance_cents'] = 296552; // two digits swapped
    const msg = await h.callError('ingest_statement', { transcription: t });
    expect(msg).toContain('do not add up');
    expect(msg).toContain('off by 0.27');
    expect(msg).toContain('Nothing was stored');
    expect(await h.call('list_accounts')).toMatchObject({ accounts: [] });
  });

  it('refuses a card reading with every sign reversed, which still adds up', async () => {
    const h = await createHarness();
    const card = {
      kind: 'credit_card',
      period: { from: '2026-10-01', to: '2026-10-31' },
      opening_balance_cents: 10000,
      closing_balance_cents: 16500,
      rows: [
        { date: '2026-10-02', description: 'COFFEE', amount_cents: 500 },
        { date: '2026-10-09', description: 'BOOKSTORE', amount_cents: 6000 },
      ],
    };
    expect(await h.callError('ingest_statement', { transcription: card })).toContain('signs look reversed');
    const right = {
      ...card,
      opening_balance_cents: -10000,
      closing_balance_cents: -16500,
      rows: card.rows.map((r) => ({ ...r, amount_cents: -r.amount_cents })),
    };
    expect(((await h.call('ingest_statement', { transcription: right })) as Ok).status).toBe('ok');
  });

  it('refuses a row dated outside the period (a misread date)', async () => {
    const h = await createHarness();
    const t = chequing();
    (t['rows'] as { date: string }[])[1] = { ...(t['rows'] as object[])[1], date: '2026-01-07' } as { date: string };
    expect(await h.callError('ingest_statement', { transcription: t })).toContain('row 2 is dated 2026-01-07');
  });

  it('several pages make one statement, and every page leaves the inbox list', async () => {
    const h = await createHarness();
    const p1 = h.putStatement('inbox/scan-1.png', PICTURE);
    const p2 = h.putStatement('inbox/scan-2.png', PICTURE_2);
    const r = (await h.call('ingest_statement', { transcription: { ...chequing(), pages: [p1, p2] } })) as Ok;
    expect(r.status).toBe('ok');
    expect(((await h.call('list_pending_statements')) as { pending: unknown[] }).pending).toEqual([]);
    // Page 2 alone is the same statement.
    expect(((await h.call('ingest_statement', { transcription: { ...chequing(), pages: [p2] } })) as { status: string }).status).toBe('already_ingested');
    // Removing the statement frees its pages: both are waiting again.
    await h.call('remove_stored_data', { batch_id: r.batch_id, dry_run: false });
    expect(((await h.call('list_pending_statements')) as { pending: unknown[] }).pending).toHaveLength(2);
  });

  it('read from the conversation, with no file: the same figures twice are one statement', async () => {
    const h = await createHarness();
    expect(((await h.call('ingest_statement', { transcription: chequing() })) as Ok).status).toBe('ok');
    expect(((await h.call('ingest_statement', { transcription: chequing() })) as { status: string }).status).toBe('already_ingested');
    // Read again with one description different: the period is stored, so it is an overlap, not a second copy.
    const t = chequing();
    (t['rows'] as { description: string }[])[0] = { ...(t['rows'] as object[])[0], description: 'PAYROLL DEP' } as { description: string };
    expect(((await h.call('ingest_statement', { transcription: t })) as { status: string }).status).toBe('period_overlap');
  });

  it('refuses a file the server reads itself, and arguments that belong to a file', async () => {
    const h = await createHarness();
    const csv = h.putStatement('inbox/x.csv', 'a,b\n');
    expect(await h.callError('ingest_statement', { transcription: { ...chequing(), pages: [csv] } })).toContain('not a picture or a PDF');
    expect(await h.callError('ingest_statement', { path: csv, transcription: chequing() })).toContain('do not go with transcription');
  });

  it('all_pending lists a picture as needs_reading instead of trying it', async () => {
    const h = await createHarness();
    h.putStatement('inbox/photo.heic', PICTURE);
    const r = (await h.call('ingest_statement', { all_pending: true })) as { counts: Record<string, number>; needs_attention: { status: string; message: string }[] };
    expect(r.counts).toEqual({ needs_reading: 1 });
    expect(r.needs_attention[0]?.message).toContain('transcription');
  });
});
