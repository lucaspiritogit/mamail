# Security

Please do not report vulnerabilities in public issues. Use
[private vulnerability reporting](https://github.com/lucaspiritogit/mamail/security/advisories/new) instead,
and never include real passwords, tokens or private mail.

Mamail is at an early stage. Only the latest version on `main` gets fixes.

## What Mamail protects

- Passwords and Microsoft refresh tokens are encrypted with Electron `safeStorage` (DPAPI on Windows).
- Mail servers are only contacted over TLS with verified certificates.
- Email HTML is sanitized and shown in a sandboxed frame without scripts. Remote images are blocked by default.

## What it does not protect

- Downloaded mail is **not** encrypted on disk. Anyone who can read your user profile can read it.
- Other programs running as your user can potentially decrypt the stored credentials.