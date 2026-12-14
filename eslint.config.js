import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist/', 'build/', 'coverage/', 'node_modules/', 'data/', 'statements/', '.claude/'] },
  // Pinned so a git worktree under .claude/worktrees/ is never taken for this project's root.
  { languageOptions: { parserOptions: { tsconfigRootDir: import.meta.dirname } } },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    rules: {
      // CLAUDE.md: strict TS, no `any`.
      '@typescript-eslint/no-explicit-any': 'error',
      // 'l' = V8's linear-time regex engine, used for user patterns (src/categorize/safe-regex.ts).
      'no-invalid-regexp': ['error', { allowConstructorFlags: ['l'] }],
      // Money must never be a float: parseFloat on amounts is a bug. Use money.ts.
      'no-restricted-globals': ['error', { name: 'parseFloat', message: 'Parse money with parseCents() in src/money.ts.' }],
      'no-restricted-properties': [
        'error',
        { object: 'Number', property: 'parseFloat', message: 'Parse money with parseCents() in src/money.ts.' },
      ],
    },
  },
  {
    // stderr is kept on disk by MCP hosts: diagnostics go through logError() (src/log.ts), which never
    // prints the data an error object carries. stdout is the MCP channel and must stay clean.
    files: ['src/**/*.ts'],
    ignores: ['src/log.ts', 'src/index.ts', 'src/app.ts'],
    rules: { 'no-console': 'error' },
  },
  {
    files: ['scripts/**/*.mjs'],
    languageOptions: { globals: { process: 'readonly', console: 'readonly' } },
  },
);
