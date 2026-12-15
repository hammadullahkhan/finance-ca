# Security policy

finance-ca runs on your own computer, opens no network connection,
and reads only the files you put in its statements folder. The threats it
does and does not defend against are listed in the README ("Privacy") and in
[docs/06-privacy-security.md](./docs/06-privacy-security.md).

The Claude Code plugin is the one exception, before the server starts: on its first
start, its launcher (`plugin/server/launch.mjs`) runs `npm install` for the server
version it names, with install scripts turned off. The server it then runs opens no
network connection.

## Reporting a vulnerability

Please report it privately through GitHub: **Security → Report a
vulnerability** on this repository. Do not open a public issue.

Include what an attacker controls (a statement file, a tool argument, the
settings file…), what they gain, and the steps to reproduce.

**Never attach a real statement, account number, or database.** If a file is
needed to reproduce the problem, make a synthetic one, or alter every amount,
name and number in a copy first.

## Supported versions

Only the latest published version receives fixes.
