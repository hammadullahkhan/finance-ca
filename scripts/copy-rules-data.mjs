// Copies src/rules/data/*.json next to the compiled loader (dist/rules/data/).
import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist/rules/data', { recursive: true });
cpSync('src/rules/data', 'dist/rules/data', { recursive: true, filter: (src) => !src.endsWith('.md') });
