# Contributing

Issues and pull requests are welcome. For larger changes, open an issue first.

1. Install Node.js 24 or newer, then run `npm install`.
2. Run `npm run dev`. Set `MAMAIL_USER_DATA` to an empty folder to keep test data away from your real profile.
3. Before opening a pull request, run `npm run typecheck`, `npm test` and `npm run build`.

Good to know:

- `src/core` is the mail engine, `src/server` and `src/main` run it, and `src/renderer` is the interface.
  See [docs/architecture.md](docs/architecture.md).
- `npm run dev:server` starts the server and web client for development.
- Tests use a fake mail server. Never commit real mail, addresses or credentials.
- Email content is hostile input. Changes to the sanitizer, the message frame or a content security policy need tests.
- Never edit an existing database migration; add a new one.

Contributions are accepted under the project's license, AGPL-3.0-only.