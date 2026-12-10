## What and why

## Checklist
- [ ] `npm run check` passes (includes the no-network and no-hardcoded-figures gates)
- [ ] No real statement data anywhere, fixtures synthetic and in `test/fixtures/` only
- [ ] Parser behaviour changed ⇒ `parser.version` bumped and golden files updated in this PR
- [ ] New figures (limits, rates, ages) live only in `src/rules/data/*.json`, with source URL and retrieval date
- [ ] New production dependency? Say why here, and confirm it makes no network calls
- [ ] No tool returns advice: numbers only (CLAUDE.md rule 1)
