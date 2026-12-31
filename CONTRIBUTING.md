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

## Releases

1. Set the new version with `npm version <version> --no-git-tag-version` and commit it to `main`.
2. Push the tag: `git tag v<version>`, then `git push origin v<version>`.
3. The **Installer** workflow tests, builds the Windows installer and puts it in a draft release. Try it, then publish the draft.

The repository variable `MS_CLIENT_ID` holds the Microsoft application (client) ID for these installers. It is not a
secret. Without it, they have no Microsoft sign-in.

The icons come from `scripts/icons.mts`. Run `npm run icons` after a change to it.
