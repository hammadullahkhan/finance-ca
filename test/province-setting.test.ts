/**
 * Provincial tax and RESP grants follow the province, and the server assumed
 * Ontario when nothing set it, without saying so: a BC user who installed the
 * extension got Ontario's figures silently. The extension now has a Province
 * field (CANADIAN_FINANCE_PROVINCE), and answers that rest on an assumed
 * province say where it came from.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, loadConfig, PROVINCE_ENV } from '../src/config.js';
import { createHarness } from './helpers/harness.js';

function home(settings?: string): string {
  const h = mkdtempSync(join(tmpdir(), 'mcf-prov-'));
  if (settings !== undefined) {
    mkdirSync(join(h, 'config'));
    writeFileSync(join(h, 'config', 'settings.json'), settings);
  }
  return h;
}

describe('where the province comes from', () => {
  it('nothing set: Ontario, marked as assumed', () => {
    const c = loadConfig(home(), {});
    expect([c.settings.province, c.provinceSource]).toEqual(['ON', 'default']);
  });

  it('the settings file, then the extension field over it', () => {
    expect(loadConfig(home('{"province":"MB"}'), {}).provinceSource).toBe('settings_file');
    const c = loadConfig(home('{"province":"MB"}'), { [PROVINCE_ENV]: ' qc ' });
    expect([c.settings.province, c.provinceSource]).toEqual(['QC', 'extension_setting']);
  });

  it('a blank field, or one the client left unfilled, is not set', () => {
    for (const v of ['', '  ', '${user_config.province}']) expect(loadConfig(home(), { [PROVINCE_ENV]: v }).provinceSource).toBe('default');
  });

  it('a code that is not a province stops with the reason', () => {
    expect(() => loadConfig(home(), { [PROVINCE_ENV]: 'Ontario' })).toThrow(ConfigError);
    expect(() => loadConfig(home(), { [PROVINCE_ENV]: 'Ontario' })).toThrow(/the Province setting \(CANADIAN_FINANCE_PROVINCE\) is "ONTARIO", which is not a province or territory code: one of AB, BC/);
  });
});

describe('answers that rest on the province', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('say when it was assumed, and not otherwise', async () => {
    vi.stubEnv(PROVINCE_ENV, '');
    const h = await createHarness();
    const assumed = (await h.call('estimate_tax', { tax_year: 2026, employment_income_cents: 6000000 })) as Record<string, unknown>;
    expect(assumed).toMatchObject({ province: 'ON', province_source: 'default', province_note: expect.stringMatching(/^No province is set, so ON is assumed\. If the user lives elsewhere, ask which/) });
    const given = (await h.call('estimate_tax', { tax_year: 2026, province: 'ON', employment_income_cents: 6000000 })) as Record<string, unknown>;
    expect(given).toMatchObject({ province_source: 'argument' });
    expect(given).not.toHaveProperty('province_note');
    expect(await h.call('get_resp_status', { tax_year: 2026 })).toMatchObject({ province_source: 'default', province_note: expect.stringMatching(/ON is assumed/) });

    const set = await createHarness({ province: 'ON' });
    expect(await set.call('get_resp_status', { tax_year: 2026 })).not.toHaveProperty('province_note');
    expect(await set.call('estimate_tax', { tax_year: 2026, employment_income_cents: 6000000 })).toMatchObject({ province_source: 'settings_file' });
  });

  it('the extension field reaches the tools', async () => {
    vi.stubEnv(PROVINCE_ENV, 'BC');
    const h = await createHarness();
    const r = (await h.call('estimate_tax', { tax_year: 2026, employment_income_cents: 6000000 })) as Record<string, unknown>;
    expect(r).toMatchObject({ province: 'BC', province_source: 'extension_setting', requires_user_input: ['rules data: BC tax data for 2026'] });
  });
});
