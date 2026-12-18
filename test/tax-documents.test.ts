/**
 * T4 slips and notices of assessment as files (doc 04 §3.4), pictures handed to the model, and receipts and bills
 * (doc 02 `ingest_statement` `document`). Figures read from a PDF reach the model, the page's name, address and SIN
 * never do; a T4 or the RRSP limit is stored only on a second call that says whose it is.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { maskLongNumbers } from '../src/ingest/mask.js';
import { readTaxDocument } from '../src/ingest/tax-docs.js';
import { createHarness, type Harness } from './helpers/harness.js';
import { makePdf } from './helpers/make-pdf.js';

const spec = (name: string): string => readFileSync(new URL(`./fixtures/tax-docs/${name}`, import.meta.url), 'utf8');
const T4 = makePdf(spec('t4.txt'));
const NOA = makePdf(spec('noa.txt'));

const pending = async (h: Harness): Promise<string[]> => ((await h.call('list_pending_statements')) as { pending: { path: string }[] }).pending.map((p) => p.path);

describe('T4 slips', () => {
  it('reads the boxes, stores nothing until the payer is given, then stores them as record_income_slip does', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/t4-2025.pdf', T4);
    const read = (await h.call('ingest_statement', { path })) as { status: string; reading: Record<string, unknown>; message: string };
    expect(read.status).toBe('tax_document');
    expect(read.reading).toMatchObject({
      document: 't4',
      tax_year: 2025,
      figures: { employment_income_cents: 6500000, income_tax_deducted_cents: 1234567, cpp_cents: 375445, cpp2_cents: 0, ei_cents: 104912, union_dues_cents: 52000 },
      other_boxes: { pension_adjustment_cents: 0 },
      problem: null,
    });
    // Only figures: not the employer, the person, or any part of the SIN.
    expect(JSON.stringify(read)).not.toMatch(/SAMPLE|789/);
    expect(h.ctx.db.prepare('SELECT COUNT(*) FROM income_slips').pluck().get()).toBe(0);

    const stored = (await h.call('ingest_statement', { path, payer: 'Sample Employer' })) as { status: string; recorded: Record<string, unknown> };
    expect(stored.status).toBe('ok');
    expect(stored.recorded).toMatchObject({ tax_year: 2025, payer: 'Sample Employer', kind: 't4', employment_income_cents: 6500000, ei_cents: 104912, union_dues_cents: 52000, rpp_cents: 0 });
    expect(await pending(h)).toEqual([]);
    expect(await h.call('ingest_statement', { path })).toMatchObject({ status: 'already_stored' });

    // Removing the slip puts the file back in the inbox list.
    await h.call('remove_income_slip', { tax_year: 2025, payer: 'Sample Employer' });
    expect(await pending(h)).toEqual([path]);
  });

  it('refuses to store a slip whose boxes disagree, and says to read it with the user', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/t4.pdf', makePdf(spec('t4.txt').replace(/(---page---[\s\S]*)65,000\.00/, '$156,000.00')));
    const read = (await h.call('ingest_statement', { path })) as { reading: { problem: string | null } };
    expect(read.reading.problem).toMatch(/box 14 shows 2 different amounts/);
    expect(await h.callError('ingest_statement', { path, payer: 'Sample Employer' })).toMatch(/do not hold together.*record_income_slip \(source_file/);
  });

  it('payer goes only with a T4', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/noa.pdf', NOA);
    expect(await h.callError('ingest_statement', { path: h.putStatement('inbox/a.csv', '11/02/2026,FAKE SHOP,5.00,,95.00\n'), payer: 'X' })).toMatch(/not one/);
    expect(await h.callError('ingest_statement', { path, payer: 'X' })).toMatch(/notice of assessment: pass account_id/);
  });
});

describe('notices of assessment', () => {
  it("stores next year's RRSP deduction limit as the RRSP's CRA figure, after checking the statement's own arithmetic", async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/noa-2025.pdf', NOA);
    const read = (await h.call('ingest_statement', { path })) as { status: string; reading: Record<string, unknown> };
    expect(read).toMatchObject({
      status: 'tax_document',
      reading: {
        document: 'notice_of_assessment',
        tax_year: 2025,
        limit_year: 2026,
        figures: { rrsp_deduction_limit_cents: 2670000, unused_rrsp_contributions_cents: 120000, available_contribution_room_cents: 2550000 },
        problem: null,
      },
    });
    expect(JSON.stringify(read)).not.toMatch(/SAMPLE/);
    expect(await h.callError('ingest_statement', { path, account_id: 'rrsp' })).toMatch(/no account rrsp/);
    await h.call('upsert_account_facts', { account_id: 'rrsp', create_account: { institution: 'Other', kind: 'rrsp' } });
    const stored = (await h.call('ingest_statement', { path, account_id: 'rrsp' })) as { status: string; facts: { key?: string; fact_key?: string; value?: unknown }[] };
    expect(stored.status).toBe('ok');
    const fact = h.ctx.db.prepare(`SELECT fact_value, as_of_date, source FROM account_facts WHERE account_id = 'rrsp' AND fact_key = 'cra_reported_room_cents'`).get();
    expect(fact).toEqual({ fact_value: '2670000', as_of_date: '2026-01-01', source: 'document' });
    expect(await pending(h)).toEqual([]);
  });

  it('refuses a statement whose lines do not add up', () => {
    const r = readTaxDocument(spec('noa.txt').replace('25,500.00', '25,050.00').split('\n').map((l) => l.replace(/@\d+ /g, '')));
    expect(r?.problem).toMatch(/does not equal the available contribution room/);
  });
});

describe('in French (wording and amounts as the reader expects them; PROVISIONAL like the English)', () => {
  const NBSP = '\u00a0';
  it('reads a T4 whose amounts group thousands with a space, never taking a group for a box number', () => {
    const r = readTaxDocument([
      'T4 État de la rémunération payée',
      'Année 2025',
      `14 Revenus d'emploi 16 500,00 22 Impôt sur le revenu retenu 2${NBSP}345,67`,
      "16 Cotisations de l'employé au RPC 900,00 18 Cotisations de l'employé à l'AE 270,60",
      '44 Cotisations syndicales 20 000,00',
    ]);
    expect(r).toMatchObject({
      document: 't4',
      tax_year: 2025,
      figures: { employment_income_cents: 1650000, income_tax_deducted_cents: 234567, cpp_cents: 90000, ei_cents: 27060 },
      not_found: [],
    });
    // "20 000,00" is an amount, not box 20; the gate then catches dues above income as a misread.
    expect(r?.figures['rpp_cents']).toBeUndefined();
    expect(r?.figures['union_dues_cents']).toBe(2000000);
    expect(r?.problem).toMatch(/more than box 14/);
  });

  it('reads an avis de cotisation, and checks its arithmetic the same way', () => {
    const lines = [
      'Avis de cotisation 2025',
      'Maximum déductible au titre des REER pour 2026 26 700,00',
      `Moins : Cotisations à un REER inutilisées et disponibles à déduire pour 2026 1${NBSP}200,00`,
      'Droits de cotisation disponibles pour 2026 25 500,00',
    ];
    expect(readTaxDocument(lines)).toMatchObject({
      document: 'notice_of_assessment',
      tax_year: 2025,
      limit_year: 2026,
      figures: { rrsp_deduction_limit_cents: 2670000, unused_rrsp_contributions_cents: 120000, available_contribution_room_cents: 2550000 },
      problem: null,
    });
    expect(readTaxDocument(lines.map((l) => l.replace('25 500,00', '25 050,00')))?.problem).toMatch(/available contribution room/);
  });
});

describe('pictures', () => {
  it('a picture path is handed to the model to read, with what to do next', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/receipt.png', Buffer.from('synthetic png bytes'));
    const res = await h.client.callTool({ name: 'ingest_statement', arguments: { path } });
    const content = res.content as { type: string; text?: string; mimeType?: string; data?: string }[];
    expect(JSON.parse(content[0]?.text ?? '{}')).toMatchObject({ status: 'needs_reading', picture_attached: true });
    expect(content[1]).toMatchObject({ type: 'image', mimeType: 'image/png', data: Buffer.from('synthetic png bytes').toString('base64') });
  });

  it('one the model cannot view is described instead', async () => {
    const h = await createHarness();
    const r = (await h.call('ingest_statement', { path: h.putStatement('inbox/scan.heic', 'x') })) as { status: string; message: string; picture_attached?: boolean };
    expect(r).toMatchObject({ status: 'needs_reading' });
    expect(r.message).toMatch(/attach it to the chat/);
    expect(r.picture_attached).toBeUndefined();
  });

  it('a T4 photo stored with record_income_slip source_file leaves the inbox list', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/t4-photo.jpg', Buffer.from('synthetic jpg bytes'));
    await h.call('record_income_slip', { tax_year: 2025, payer: 'Sample', kind: 't4', employment_income_cents: 100000, income_tax_deducted_cents: 10000, source_file: path });
    expect(await pending(h)).toEqual([]);
  });
});

describe('receipts and bills', () => {
  // A PDF bill: text the server cannot file itself. Synthetic; the account number is made up.
  const BILL = makePdf(['@40 Faketown Hydro', '@40 Account number 4417 2290 1188 3305', '@40 Bill date 2025-04-02', '@40 Amount due @300 182.40', '@40 Due date 2025-04-23'].join('\n'));

  it('a PDF no statement format fits hands its text over, masked, and goes in as a document', async () => {
    const h = await createHarness();
    const path = h.putStatement('inbox/hydro.pdf', BILL);
    const r = (await h.call('ingest_statement', { path })) as { status: string; text: string[]; text_truncated: boolean; message: string };
    expect(r).toMatchObject({ status: 'needs_reading', text_truncated: false, message: expect.stringMatching(/nothing was stored.*document/) });
    expect(r.text).toEqual(['Faketown Hydro', 'Account number …3305', 'Bill date 2025-04-02', 'Amount due 182.40', 'Due date 2025-04-23']);
    expect(await pending(h)).toEqual([path]);
    // In a batch, a short note instead of the text: one file's own call returns it.
    const all = (await h.call('ingest_statement', { all_pending: true })) as { needs_attention: Record<string, unknown>[] };
    expect(all.needs_attention).toEqual([{ path, status: 'needs_reading', message: expect.stringMatching(/as path returns its text/) }]);
    const many = (await h.call('ingest_statement', { paths: [path] })) as { results: Record<string, unknown>[] };
    expect(many.results[0]).not.toHaveProperty('text');
    const stored = (await h.call('ingest_statement', { document: { kind: 'bill', date: '2025-04-02', payee: 'Faketown Hydro', amount_cents: 18240, due_date: '2025-04-23', pages: [path] } })) as { status: string };
    expect(stored.status).toBe('ok');
    expect(await pending(h)).toEqual([]);
    expect(((await h.call('ingest_statement', { path })) as { status: string }).status).toBe('already_stored');
  });

  it('a receipt counts toward its deduction category and is matched to the payment', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { path: h.putStatement('inbox/a.csv', '03/10/2025,FAKETOWN DENTAL,250.00,,750.00\n'), bank: 'TD', format: 'chequing_csv' });
    const path = h.putStatement('inbox/dentist.jpg', Buffer.from('synthetic receipt'));
    const r = (await h.call('ingest_statement', { document: { kind: 'receipt', date: '2025-03-10', payee: 'Faketown Dental', amount_cents: 25000, category: 'Dental', pages: [path] } })) as {
      status: string;
      document: { document_id: string; category: string };
      paid_by: { date: string } | null;
    };
    expect(r).toMatchObject({ status: 'ok', document: { category: 'Dental' }, paid_by: { date: '2025-03-10' } });
    expect(await pending(h)).toEqual([]);
    const d = (await h.call('list_potential_deductions', { tax_year: 2025 })) as { potential_deductions: { key: string; receipt_count: number; receipts_total_cents: number }[] };
    expect(d.potential_deductions.find((x) => x.receipt_count > 0)).toMatchObject({ receipt_count: 1, receipts_total_cents: 25000 });
    // Listed on request; the dentist's name only when health detail is asked for.
    type Listed = { potential_deductions: { receipts?: { payee: string | null; amount_cents: number; paid_by: unknown }[] }[] };
    const plain = (await h.call('list_potential_deductions', { tax_year: 2025 })) as Listed;
    expect(plain.potential_deductions.every((x) => x.receipts === undefined)).toBe(true);
    const hidden = (await h.call('list_potential_deductions', { tax_year: 2025, include_receipts: true })) as Listed;
    expect(hidden.potential_deductions.flatMap((x) => x.receipts ?? [])).toEqual([expect.objectContaining({ payee: null, amount_cents: 25000, paid_by: expect.objectContaining({ date: '2025-03-10' }) })]);
    expect(JSON.stringify(hidden)).not.toMatch(/Faketown/i);
    // A receipt outside every deduction category is listed too, so it can be found and removed.
    await h.call('ingest_statement', { document: { kind: 'receipt', date: '2025-06-01', payee: 'Sample Electronics', amount_cents: 89999, category: 'Shopping' } });
    const other = (await h.call('list_potential_deductions', { tax_year: 2025, include_receipts: true })) as { other_receipts: { payee: string; category: string }[] };
    expect(other.other_receipts).toEqual([expect.objectContaining({ payee: 'Sample Electronics', category: 'Shopping' })]);
    expect(JSON.stringify(other.other_receipts)).not.toMatch(/Dental/);
    const shown = (await h.call('list_potential_deductions', { tax_year: 2025, include_receipts: true, include_sensitive_detail: true })) as Listed;
    expect(shown.potential_deductions.flatMap((x) => x.receipts ?? []).map((r) => r.payee)).toEqual(['Faketown Dental']);
    // The same receipt again is one receipt.
    await h.call('ingest_statement', { document: { kind: 'receipt', date: '2025-03-10', payee: 'Faketown Dental', amount_cents: 25000, category: 'Dental' } });
    expect(h.ctx.db.prepare("SELECT COUNT(*) FROM documents WHERE payee = 'Faketown Dental'").pluck().get()).toBe(1);
    // Removed, its picture is waiting again.
    await h.call('remove_stored_data', { document_id: r.document.document_id, dry_run: false });
    expect(await pending(h)).toEqual([path]);
  });

  it('a bill shows in get_bills with its due date, paid once the payment is stored', async () => {
    const h = await createHarness();
    await h.call('ingest_statement', { document: { kind: 'bill', date: '2026-11-01', due_date: '2026-11-20', payee: 'Faketown Hydro', amount_cents: 11460 } });
    const before = (await h.call('get_bills')) as { bills_on_file: { due_date: string; paid_by: unknown; category: string | null }[] };
    expect(before.bills_on_file).toEqual([expect.objectContaining({ due_date: '2026-11-20', paid_by: null, category: 'Utilities' })]);
    await h.call('ingest_statement', { path: h.putStatement('inbox/a.csv', '11/18/2026,FAKETOWN HYDRO,114.60,,885.40\n'), bank: 'TD', format: 'chequing_csv' });
    const after = (await h.call('get_bills')) as { bills_on_file: { paid_by: { date: string } | null }[] };
    expect(after.bills_on_file[0]?.paid_by).toMatchObject({ date: '2026-11-18' });
  });

  it('refuses a receipt dated in the future, an unknown category, or a due date on a receipt', async () => {
    const h = await createHarness();
    const base = { kind: 'receipt', date: '2026-01-05', payee: 'Sample', amount_cents: 100 };
    expect(await h.callError('ingest_statement', { document: { ...base, date: '2027-01-01' } })).toMatch(/after today/);
    expect(await h.callError('ingest_statement', { document: { ...base, category: 'Nope' } })).toMatch(/no category Nope/);
    expect(await h.callError('ingest_statement', { document: { ...base, due_date: '2026-02-01' } })).toMatch(/due_date is for a bill/);
    expect(await h.callError('ingest_statement', { document: base, path: 'inbox/x.csv' })).toMatch(/do not go with document/);
  });
});

it('a SIN written with dashes keeps only its last 4 digits; a phone number and a date are untouched', () => {
  expect(maskLongNumbers('SIN 123-456-789, call 416-555-1234 by 2026-11-03')).toBe('SIN …6789, call 416-555-1234 by 2026-11-03');
});
