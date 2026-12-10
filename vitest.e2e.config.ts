import { defineConfig } from 'vitest/config';

/** End-to-end tests against the built server (`npm run test:e2e` builds first). */
export default defineConfig({
  test: {
    include: ['test/e2e/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30000,
  },
});
