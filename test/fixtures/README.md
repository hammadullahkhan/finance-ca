# Test fixtures — SYNTHETIC ONLY

Every file in this directory is **synthetic**: invented merchants, invented
amounts, masks set to `0000`, no names, no addresses, no account numbers.
None of it came from a real statement.

**Never add a real statement here, even partially or "redacted by hand".**
Build fixtures by writing them from scratch in the *shape* of a real export.
The pre-commit hook (`scripts/check-private-data.mjs`) scans these files for
anything shaped like an account number, card number or SIN and blocks the
commit, but it cannot recognise every kind of personal data: the rule above
is what keeps this repository safe to publish (docs/06 §5).

Each parser has at least three fixtures (docs/04 §6): a typical statement,
an edge case, and a malformed input. Expected parser output lives in
`test/golden/`.
