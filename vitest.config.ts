import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    exclude: ['test/e2e/**', '**/node_modules/**'],
    environment: 'node',
    // Fixed clocks are UTC instants; "today" is the local date (localDate). Pin the zone so the
    // suite gives the same answers on every machine; test/timezone.test.ts sets others itself.
    env: { TZ: 'UTC' },
  },
});
