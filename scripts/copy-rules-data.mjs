// Copies src/rules/data/*.json next to the compiled loader (dist/rules/data/), and the plugin skills to dist/skills/.
import { cpSync, mkdirSync } from 'node:fs';
mkdirSync('dist/rules/data', { recursive: true });
cpSync('src/rules/data', 'dist/rules/data', { recursive: true, filter: (src) => !src.endsWith('.md') });

// The plugin's skills, served as MCP prompts by the server (src/server/prompts.ts).
mkdirSync('dist/skills', { recursive: true });
cpSync('plugin/skills', 'dist/skills', { recursive: true });
