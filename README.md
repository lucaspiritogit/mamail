# Mamail

An open source email client that shows all your accounts in one inbox, and lets your own AI agent help with it.
Use it as a desktop app that keeps everything on your computer, or host it yourself and open it in a browser.

![Mamail in dark mode](docs/screenshot-dark.png)

> **Early version.** Sending is new. Try Mamail on unimportant mail first.
> It is developed and tested on Windows; other systems are untested.

## Features

- One combined inbox, plus unread and starred views and every folder of each account
- Write, reply and forward in plain text, with attachments, drafts that save themselves, and a few seconds to cancel
- Mark, star, archive, move and trash, with undo, and search
- Desktop app and self-hosted web client from the same code
- Agents: a briefing, a tidy inbox or an answer from the Claude Code you already use, or connect any MCP client
- Gmail, Outlook.com, Hostinger, Titan, Yahoo, iCloud and other IMAP providers
- Automatic server settings for many providers
- Encrypted passwords and sign-in tokens
- Remote images blocked until you allow them, for one mail or always
- Light and dark themes

Not there yet: opening attachments, writing formatted (HTML) mail, drafts in the mail server's own Drafts folder,
automatic updates, and installers for macOS and Linux.

![Writing a reply in Mamail](docs/compose.png)

## Run it

You need [Node.js](https://nodejs.org) 24 or newer.

```sh
git clone https://github.com/lucaspiritogit/mamail.git
cd mamail
npm install
npm start
```

### Windows installer

`npm run dist` creates `dist/Mamail-Setup-<version>.exe`. It installs Mamail for the current user, without administrator
rights. To update, run a newer installer; your mail and accounts stay, also when you uninstall.

The installer is not signed, so Windows may warn about an unknown publisher: choose **More info > Run anyway**, but only for
an installer that you built or that comes from this repository. If you use Microsoft sign-in, set it up
[as below](#microsoft-sign-in) before you build.

### On a server

To host it on a server and use it in a browser, see [docs/self-hosting.md](docs/self-hosting.md). The desktop app can
connect to that server too: press Alt to open its menu.

## Agents

![A briefing in Mamail](docs/agent.png)

Mamail has an MCP server and can start the Claude Code that you installed and logged in to yourself. Agents can never
send mail or delete it for good, and you can undo what they change. Mail that an agent reads is sent to its model
provider, and a malicious email can try to mislead an agent. Read [docs/ai-agents.md](docs/ai-agents.md) first.

Mamail is an independent project and is not made or endorsed by Anthropic.

## Connect an account

| Provider | What you need |
|---|---|
| Gmail | An [app password](https://support.google.com/accounts/answer/185833) (needs 2-Step Verification) |
| Yahoo | An [app password](https://help.yahoo.com/kb/SLN15241.html) |
| iCloud | An [app-specific password](https://support.apple.com/en-us/102654) |
| Hostinger, Titan, other IMAP | Your mailbox password |
| Outlook.com, Microsoft 365 | Microsoft sign-in, set up as below |

### Microsoft sign-in

Microsoft requires a registered app, so each build brings its own:

1. In the [Microsoft Entra admin center](https://entra.microsoft.com), open **App registrations** and register an
   app for **any Entra ID tenant and personal Microsoft accounts**.
2. Under **Authentication**, add the platform **Mobile and desktop applications** with the redirect URI
   `http://localhost`.
3. Under **API permissions**, add the delegated permissions `IMAP.AccessAsUser.All` for reading and `SMTP.Send` for
   sending.
4. Only for a self-hosted server: under **Authentication**, turn on **Allow public client flows**.
5. Copy `.env.example` to `.env`, enter the **Application (client) ID**, and run `npm start` again. There is no client secret.

For Outlook.com, also turn on **Settings > Mail > Forwarding and IMAP > Let devices and apps use IMAP**. Work and
school accounts may need approval from an administrator.

Microsoft accounts that you added before Mamail could send have to sign in once more. Until then they only receive;
Mamail tells you when you write from one.

## Privacy

There is no telemetry. Mamail contacts your mail servers, Microsoft if you use its sign-in, the model provider of an
agent if you use one, and, to find server settings, the domain of your address and Mozilla's settings database (which only receives the domain). Remote
images load only when you ask for them or turn on **Always load images in mail** in the settings. Downloaded mail is stored unencrypted in your user profile; see
[SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/architecture.md](docs/architecture.md). Report security problems [privately](SECURITY.md).

## License

[AGPL-3.0-only](LICENSE). The bundled fonts, Inter and OpenMono, use the SIL Open Font License 1.1; their licenses
are in [src/renderer/src/assets/fonts](src/renderer/src/assets/fonts).