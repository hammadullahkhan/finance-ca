# Contributing

Thanks for helping. The most useful contributions are **new bank formats and
fixes to existing layouts**: see the [parser guide](./docs/parser-guide.md).

## Get credited

In your first pull request, add yourself to [CONTRIBUTORS.md](./CONTRIBUTORS.md) and to the Contributors
list on the project page (`docs/index.html`). A test checks that the two match.

## The one rule that matters most

**Never commit, paste or attach real financial data**, not even part of a
statement. That covers issues, pull requests, fixtures, screenshots and logs.
Change every amount and merchant name, and keep at most the last 4 digits of
any number. The pre-commit hook and CI block the obvious cases (statement
files outside `test/fixtures/`, long digit runs); they can't catch everything.

## Setup

```sh
git clone https://github.com/hammadullahkhan/finance-ca.git
cd finance-ca
npm install          # also installs the pre-commit hook (.githooks/)
npm run check        # typecheck, lint, all tests
npm run test:e2e     # builds, then runs the server as a real stdio process
```

Node.js 22.13 or later.

## Project rules

These are enforced by review, and several by tests (full list in
[CLAUDE.md](./CLAUDE.md)):

1. **The server reports; the model reasons.** No tool returns advice or a
   recommendation, and none is named `suggest_*`, `advise_*`, `recommend_*`
   or `should_i_*`. Return the numbers instead.
2. **Money is integer cents.** All money math goes through `src/money.ts`.
3. **Money out is negative, money in is positive,** whatever the bank prints.
4. **Dates are `YYYY-MM-DD` strings.** No `Date` objects or timezones in storage.
5. **No network access at runtime.** `test/no-network.test.ts` is a release
   gate. No dependency that makes network calls.
6. **No dollar figure, limit, rate or age cutoff in code.** They live in
   `src/rules/data/<year>.json` with the canada.ca URL and retrieval date.
   `test/no-hardcoded-figures.test.ts` enforces this. A structural number that
   trips it can carry `// not-a-figure: <reason>`.
7. **Contribution room is never guessed;** it starts from the user's CRA figure.
8. **Only the last 4 digits** of an account number are ever stored. Names and
   addresses are never collected.

## Pull requests

- Keep `npm run check` green.
- If a parser's output changes, bump its `version` and update its golden files
  in the same PR.
- Updating rules data (`src/rules/data/*.json`): cite the canada.ca or CRA page
  for each figure, with its retrieval date. Figures from memory, blogs or other
  calculators aren't accepted.
- A new production dependency needs a reason in the PR. Keep the total under 15.
- Add a line to `CHANGELOG.md` under *Unreleased*.

## Reporting a security or privacy problem

If you find a way the server could leak data, such as a network call or a path
escape, please open an issue without exploit detail and ask for a private
contact, rather than posting the details publicly.
