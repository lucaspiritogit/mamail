# Run a Mamail server

A Mamail server keeps your mail in sync around the clock and shows it in any browser and in the desktop app. It
belongs to one person: there is one password and no other users.

## Start it

### With Docker

```sh
git clone https://github.com/lucaspiritogit/mamail.git
cd mamail
cp .env.example .env
```

Set `MAMAIL_PUBLIC_URL` in `.env` to the address you will open. To try it on this computer first, use the two lines
for that in the file. Then:

```sh
docker compose up -d --build
docker compose logs mamail
```

### Without Docker

You need [Node.js](https://nodejs.org) 24 or newer.

```sh
npm ci
npm run build
npm run server
```

This reads `.env`, too. Data goes to `.mamail-server` in your home folder unless you set `MAMAIL_DATA_DIR`.

### Choose your password

The first start prints a setup code. Open Mamail, enter the code, and choose a password with at least 12 characters.
The code works once, and a restart before that prints a new one.

After five wrong attempts, a visitor has to wait up to 15 minutes. A login lasts 30 days, or 7 days without use.

## HTTPS

Your password and mail must not cross a network unencrypted. Mamail therefore listens on this computer only, and
refuses other addresses unless `MAMAIL_PUBLIC_URL` starts with `https://`. A reverse proxy adds the encryption. With
[Caddy](https://caddyserver.com), this is the whole configuration, including the certificate:

```
mail.example.com {
	reverse_proxy 127.0.0.1:8425
}
```

```sh
# .env
MAMAIL_PUBLIC_URL=https://mail.example.com
MAMAIL_TRUSTED_PROXY=127.0.0.1
```

- **`MAMAIL_TRUSTED_PROXY`** lists the addresses your proxy connects from. Only these may say who the visitor is.
  Without it, all visitors share one login limit, so a stranger's wrong guesses can lock you out for a while. With Docker,
  the proxy usually appears as the gateway of the container network; find it with
  `docker network inspect mamail_default`.
- **Other proxies** must pass on the original `Host` header, and must not buffer `/api/events` or cut quiet
  connections in under 30 seconds. In nginx, add `proxy_set_header Host $host;` and
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`.
- **A private network** such as a VPN is safer than an address that everybody can reach.

`MAMAIL_INSECURE_ALLOW_HTTP=true` switches the check off. Anybody on the network can then read everything.

## Settings

| Variable | Meaning | Default |
|---|---|---|
| `MAMAIL_PUBLIC_URL` | The address you open, without a path. Mamail answers to no other name | `http://127.0.0.1:8425` |
| `MAMAIL_HOST` | Address to listen on | `127.0.0.1` |
| `MAMAIL_PORT` | Port to listen on. With Docker, the port on your computer | `8425` |
| `MAMAIL_DATA_DIR` | Folder for the database and the key | `~/.mamail-server` |
| `MAMAIL_SECRET_KEY` | 32 random bytes in base64 or hex, instead of the key file | |
| `MAMAIL_TRUSTED_PROXY` | IP addresses or networks of your reverse proxy, separated by commas | |
| `MAMAIL_ALLOW_PRIVATE_IMAP` | `true` allows mail servers in your own network, for reading and for sending | `false` |
| `MAMAIL_MS_CLIENT_ID` | Your Microsoft app registration, see below | |
| `MAMAIL_INSECURE_ALLOW_HTTP` | `true` allows access over a network without HTTPS | `false` |

## What is stored, and backups

The data folder (the `data` volume with Docker) contains:

- `mamail.db`: your mail, drafts, accounts and settings. The mail is **not encrypted**.
- `secret.key`: the key for the stored mail logins, unless you set `MAMAIL_SECRET_KEY`.

**Whoever has both the database and the key can read your mail logins.** Keep the backup of the key apart from the
backup of the database. If you lose the key, the mail stays, but you have to enter every mail login again. On Windows,
the files have the permissions of their folder, so keep the folder inside your user profile.

Stop Mamail before you copy the folder, because the newest changes may still be in `mamail.db-wal`:

```sh
docker compose stop
docker compose run --rm -T mamail tar cz -C /data . > mamail-backup.tgz
docker compose start
```

This archive contains the key as well. Store it encrypted, or take `secret.key` out.

## Sending

A mail waits ten seconds before it leaves, so that you can still cancel it. The server sends it, so you can close the
browser. If you stop Mamail during these seconds, the mail is not sent and stays in your drafts with a note.

Your server connects to port 465 or 587 of your mail provider. Some hosting companies block these ports until you ask
them to open them. A reverse proxy must accept requests of 25 MB for attachments; in nginx, add
`client_max_body_size 25m;`.

## Update

Make a backup, then:

```sh
git pull
docker compose up -d --build
```

Without Docker, run `npm ci && npm run build` after `git pull`, and restart. An older version cannot open a database
that a newer one has changed.

## Forgot the password

This removes the password and logs out every browser. Mail and accounts stay. The next start prints a new setup code.

```sh
docker compose stop
docker compose run --rm mamail node out/server/index.mjs reset-password
docker compose up -d
docker compose logs mamail
```

Without Docker, stop Mamail and run `npm run server -- reset-password`.

## Microsoft accounts

Register an app as described in the [README](../README.md#microsoft-sign-in). A server needs one more setting: under
**Authentication**, turn on **Allow public client flows**. Then set `MAMAIL_MS_CLIENT_ID` and restart.

Sending mail needs the delegated permission `SMTP.Send` in addition to `IMAP.AccessAsUser.All`. An account that you
added before Mamail could send keeps reading, and asks you to sign in once more before its first mail. Many
organizations turn off "Authenticated SMTP", and only their administrator can turn it on for a mailbox.

When you add an account, Mamail shows a code to enter on Microsoft's page. Only ever enter a code that you just asked
for yourself. Some organizations block this kind of sign-in.

## Desktop app

Press Alt and choose **Mail from > Mamail server**. The window then shows your server like a browser would, and the
mail stays on the server. **Mail from > This computer** switches back; the two do not share any mail or accounts.

## Agents

**Outside agents**, such as Claude Code on your laptop, connect to `/mcp` at your public address. Create a connection
in Mamail to get its token.

**Runs inside Mamail** (briefing, organize, ask) need Claude Code next to the server. Mamail does not include it,
because its terms do not allow us to pass it on. Without Docker, install it for the user that runs Mamail. With
Docker, add it to an image of your own. Save this as `Dockerfile.claude`:

```dockerfile
FROM mamail
USER root
RUN npm install -g @anthropic-ai/claude-code
USER node
ENV DISABLE_AUTOUPDATER=1 CLAUDE_CONFIG_DIR=/tmp/claude
```

And this as `compose.override.yaml`, which Docker Compose reads by itself:

```yaml
services:
  mamail:
    image: mamail-claude
    build: !reset null
    environment:
      CLAUDE_CODE_OAUTH_TOKEN: ${CLAUDE_CODE_OAUTH_TOKEN}
```

Then:

1. On a computer with a browser, run `claude setup-token`. It prints a token for your Claude subscription.
2. Add it to `.env` as `CLAUDE_CODE_OAUTH_TOKEN=...`. For an API key, use `ANTHROPIC_API_KEY` in both files instead.
3. Build both images and start Mamail. Do the same for every update:

   ```sh
   docker compose -f compose.yaml build
   docker build -t mamail-claude -f Dockerfile.claude .
   docker compose up -d
   ```

Mamail passes this variable on to Claude Code and never reads, stores or logs it. Do not put it into a Dockerfile, where
it would become part of the image.
