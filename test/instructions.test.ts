import { expect, it } from 'vitest';
import { ALL_TOOLS } from '../src/server/tools/index.js';
import { createHarness } from './helpers/harness.js';

it('the client gets short instructions that name only real tools and give no advice', async () => {
  const text = (await createHarness()).client.getInstructions() ?? '';
  expect(text.length).toBeGreaterThan(200);
  expect(text.length).toBeLessThan(1600);
  const known = new Set(ALL_TOOLS.map((t) => t.name));
  const named = (text.match(/\b(?:get|list|set|query|ingest|upsert|record|remove|find|project|estimate)_[a-z_]+/g) ?? []).filter((w) => !known.has(w));
  expect(named).toEqual([]);
  expect(text).not.toMatch(/you should|recommend|suggest/i);
});
