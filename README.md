# Mamail

An open source email client that shows all your accounts in one inbox, and lets your own AI agent help with it.
Use it as a desktop app that keeps everything on your computer, or host it yourself and open it in a browser.

![Mamail in dark mode](docs/screenshot-dark.png)

> **Early version.** Mamail reads and organizes mail, but cannot send any yet. Try it on unimportant mail first.
> It is developed and tested on Windows; other systems are untested.

## Features

- One combined inbox, plus unread and starred views and every folder of each account
- Mark, star, archive, move and trash, with undo, and search
- Desktop app and self-hosted web client from the same code
- Agents: a briefing, a tidy inbox or an answer from the Claude Code you already use, or connect any MCP client
- Gmail, Outlook.com, Hostinger, Titan, Yahoo, iCloud and other IMAP providers
- Automatic server settings for many providers
- Encrypted passwords and sign-in tokens
- Remote images blocked until you allow them
- Light and dark themes

Not there yet: sending, opening attachments and an installer.

## Run it

You need [Node.js](https://nodejs.org) 24 or newer.

```sh
git clone https://github.com/lucaspiritogit/mamail.git
cd mamail
npm install
npm start
```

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
3. Only for a self-hosted server: under **Authentication**, turn on **Allow public client flows**.
4. Copy `.env.example` to `.env`, enter the **Application (client) ID**, and run `npm start` again. There is no client secret.

For Outlook.com, also turn on **Settings > Mail > Forwarding and IMAP > Let devices and apps use IMAP**. Work and
school accounts may need approval from an administrator.

## Privacy

There is no telemetry. Mamail contacts your mail servers, Microsoft if you use its sign-in, the model provider of an
agent if you use one, and, to find server settings, the domain of your address and Mozilla's settings database (which only receives the domain). Remote
images load only when you ask for them. Downloaded mail is stored unencrypted in your user profile; see
[SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/architecture.md](docs/architecture.md). Report security problems [privately](SECURITY.md).

## License

[AGPL-3.0-only](LICENSE). The hornero is made from a [photo by Dario Sanches](https://commons.wikimedia.org/wiki/File:Furnarius_rufus-4.jpg)
and is under [CC BY-SA 2.0](src/renderer/src/assets/hornero/LICENSE.txt), also in the screenshots. The bundled fonts, Inter and OpenMono, use the SIL Open Font License 1.1; their licenses
are in [src/renderer/src/assets/fonts](src/renderer/src/assets/fonts).