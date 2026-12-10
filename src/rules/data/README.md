# Rules data

One file per tax year, `<year>.json`, validated against `src/rules/schema.ts`.
These files are the **only** place a policy figure (limit, bracket, rate, age
cutoff) may appear (CLAUDE.md rule 6).

Every figure is taken directly from a canada.ca / CRA page. Record each page in
`sources` with its URL and retrieval date. Set `status: "verified"` only when
every figure has been checked against those pages; otherwise `unverified`
(or `projected` for a future year). Never fill a figure from memory, an old
file, or a blog post.
