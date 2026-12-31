# Security

Please do not report vulnerabilities in public issues. Use
[private vulnerability reporting](https://github.com/lucaspiritogit/mamail/security/advisories/new) instead,
and never include real passwords, tokens or private mail.

Mamail is at an early stage. Only the latest version on `main` gets fixes.

## What Mamail protects

- Passwords and Microsoft refresh tokens are encrypted: with Electron `safeStorage` (DPAPI on Windows) in the desktop
  app, and with AES-256-GCM and a key file or `MAMAIL_SECRET_KEY` on a server.
- A self-hosted server has one owner with a password, listens on loopback by default and refuses plain HTTP elsewhere.
- Agents can only read and make changes that can be undone. They cannot send or permanently delete mail.
- Mail servers are only contacted over TLS with verified certificates.
- Email HTML is sanitized and shown in a sandboxed frame without scripts. Remote images are blocked by default. A setting can
  always load them, except in spam.

## What it does not protect

- Downloaded mail is **not** encrypted on disk. Anyone who can read your user profile can read it.
- Other programs running as your user can potentially decrypt the stored credentials.
- Whoever has both the database and the key of a server can read the stored logins.
- A malicious email can try to mislead an agent that reads it. See [docs/ai-agents.md](docs/ai-agents.md#prompt-injection).