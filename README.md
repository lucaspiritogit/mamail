# Mamail

An open source desktop email client that shows all your accounts in one inbox. Your mail goes straight from
your providers to your computer, with no server in between.

![Mamail in dark mode](docs/screenshot-dark.png)

> **Early version.** Mamail can only read mail so far, and it never changes anything on the mail server.
> It is developed and tested on Windows; other systems are untested.

## Features

- One combined inbox, plus unread and starred views and every folder of each account
- Gmail, Outlook.com, Hostinger, Titan, Yahoo, iCloud and other IMAP providers
- Automatic server settings for many providers
- Encrypted passwords and sign-in tokens
- Remote images blocked until you allow them
- Light and dark themes

Not there yet: sending, deleting, marking as read, opening attachments, search and an installer.

## Run it

You need [Node.js](https://nodejs.org) 24 or newer.

```sh
git clone https://github.com/lucaspiritogit/mamail.git
cd mamail
npm install
npm start
```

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
3. Copy `.env.example` to `.env`, enter the **Application (client) ID**, and run `npm start` again. There is no client secret.

For Outlook.com, also turn on **Settings > Mail > Forwarding and IMAP > Let devices and apps use IMAP**. Work and
school accounts may need approval from an administrator.

## Privacy

There is no telemetry. Mamail contacts your mail servers, Microsoft if you use its sign-in, and, to find server
settings, the domain of your address and Mozilla's settings database (which only receives the domain). Remote
images load only when you ask for them. Downloaded mail is stored unencrypted in your user profile; see
[SECURITY.md](SECURITY.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security problems [privately](SECURITY.md).

## License

[AGPL-3.0-only](LICENSE). The bundled fonts, Inter and OpenMono, use the SIL Open Font License 1.1; their licenses
are in [src/renderer/src/assets/fonts](src/renderer/src/assets/fonts).