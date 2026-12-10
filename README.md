# mcp-canadian-finance

An MCP (Model Context Protocol) server that gives an AI assistant structured,
read-only access to **your own** Canadian financial data — bank and credit card
statements, bills, mortgage terms, and tax room — so the assistant can reason
over it and answer questions like *"where is my money actually going?"* or
*"am I leaving RESP grant money on the table?"*

The server does **not** generate advice. It parses, normalizes, stores, and
reports. The reasoning happens in the model.

---

## Why this exists

Personal-finance tooling is overwhelmingly US-first. Canadians get second-class
support for the things that actually matter here:

- **Statement formats** — TD, RBC, Scotiabank, BMO and CIBC each export PDFs and
  CSVs with their own layout quirks. None of them agree on anything.
- **Registered accounts** — RRSP contribution room, TFSA limits, RESP with the
  20% CESG match, FHSA. No US tool models these.
- **Mortgage math** — Canadian mortgages use 5-year terms with renewal and
  semi-annual compounding, not the US 30-year fixed model that every calculator
  library assumes.

This project fills that gap, as an open-source parsing and rules layer that
anyone can install.

## What ships publicly vs. what stays private

| Layer | Contents | Shared? |
|---|---|---|
| **Parsers & rules** | Statement parsers, categorization engine, tax/mortgage calculators | Open source — this repo |
| **Your data** | Parsed transactions, balances, account metadata | Local only. `.gitignore`d. Never committed, never uploaded. |

## Status

**Specification phase.** No code yet. See [`docs/`](./docs) for the full spec set:

| Doc | Covers |
|---|---|
| [01-overview.md](./docs/01-overview.md) | Goals, non-goals, architecture, tech stack |
| [02-mcp-tools.md](./docs/02-mcp-tools.md) | The MCP tool contract |
| [03-data-model.md](./docs/03-data-model.md) | SQLite schema |
| [04-statement-parsers.md](./docs/04-statement-parsers.md) | Parser architecture and bank format registry |
| [05-canadian-rules.md](./docs/05-canadian-rules.md) | Tax and mortgage rules engine |
| [06-privacy-security.md](./docs/06-privacy-security.md) | Local-first guarantees and threat model |
| [07-roadmap.md](./docs/07-roadmap.md) | Phased delivery plan |

Project rules and build order for AI coding agents: [`CLAUDE.md`](./CLAUDE.md).

## Licence

MIT (intended — not yet applied).

## Not financial advice

This is a tool for viewing and querying your own financial records. It is not a
financial advisor, it does not make recommendations on its own behalf, and
nothing it reports should be treated as professional tax or investment advice.
