# Agents

There are two ways to let an AI agent work with your mail:

- **Connections**: an agent that you already use, such as Claude Code, connects to Mamail over MCP.
- **Runs**: Mamail starts the Claude Code on this computer for one task: a briefing, tidying the inbox, or a question.

Either way, the mail that an agent reads is sent to the provider of its model, for Claude Code normally Anthropic.

## What an agent can do

| Access | Tools |
|---|---|
| Read | `list_accounts`, `list_folders`, `list_messages`, `search_messages`, `read_message`, `list_activity` |
| Organize | also `mark_messages`, `star_messages`, `archive_messages`, `move_messages`, `trash_messages`, `undo_activity` |

There is no tool for sending, for deleting for good, or for accounts, passwords, connections and settings.

Changes appear in the activity list with the name of the agent, and you can undo them there. An agent can undo only its
own changes. One call changes at most 50 messages, and one connection at most 500 messages in 30 calls per minute.

## Connect Claude Code

Create a connection in Mamail. It shows the address and a token, once. Then run, with your own values:

```
claude mcp add --transport http --scope user mamail http://127.0.0.1:8425/mcp --header "Authorization: Bearer mamail_..."
```

`--scope user` makes it available in all your projects. Check it with `claude mcp list`, or `/mcp` in a session.
Claude Code stores the token as plain text in its own configuration, and your terminal may keep the command in its
history. If the token gets out, remove the connection in Mamail. It stops working at once.

An agent in a normal Claude Code session also has its other tools, such as the shell and the web. Mamail cannot limit
those. Choose read access unless you need more, and read [Prompt injection](#prompt-injection).

Other MCP clients work if they support streamable HTTP and can send an `Authorization` header.

## Claude Desktop

Not directly, today. Connectors that you add in Claude Desktop are opened from Anthropic's servers, which cannot reach
an address on your computer. Servers in `claude_desktop_config.json` do run locally, but as programs that talk over
standard input and output, and Mamail does not have one. Third-party bridges between the two exist. We have not tested
any, and a bridge sees your token and your mail.

## claude.ai

This needs a Mamail server that the internet can reach over HTTPS on port 443. Mamail does not support the OAuth sign-in
that connectors normally use. [Anthropic's guide](https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp)
also describes API keys sent as `Authorization: Bearer`, which is what a connection token is, but we have not tested
that. Consider first whether you want your mail to be reachable from the internet.

## Runs

Mamail runs Claude Code, which you install and log in to yourself. Mamail does not include or change it. One run at a
time, at most ten minutes. The last 50 runs are kept.

| Run | Access |
|---|---|
| Briefing: what needs an answer, deadlines, what can wait | Read |
| Question about your mail | Read |
| Organize: archives clear cases such as newsletters, and lists what it did | Organize |

### Login and usage

Claude Code uses its own login. Mamail never asks for it, reads it, stores it or logs it. Runs count towards the usage
limits of your Claude plan, or are billed to your API key, like any other use of Claude Code.

- **On your computer**: run `claude` once in a terminal and log in.
- **On a server**: run `claude setup-token` on a computer with a browser. It prints a token that is valid for one year and
  needs a paid Claude plan. Set it as `CLAUDE_CODE_OAUTH_TOKEN` in the environment of the Mamail server and restart it.
- **API key, Bedrock, Google Cloud or Foundry**: set the variables that Claude Code expects in Mamail's environment.

Runs ignore Claude Code's user settings file. A login that exists only there, such as `apiKeyHelper` or an `env` block,
therefore does not work in runs. Set environment variables instead.

### How a run is isolated

- No built-in tools: no shell, files, web or subagents (`--tools ""`).
- Only Mamail's MCP server (`--strict-mcp-config`), and no connectors of your claude.ai account.
- No user or project settings, hooks, plugins, skills, memory or `CLAUDE.md` (`--restricted`,
  `--disable-slash-commands`). Settings that an organization manages still apply.
- Nothing asks for permission: what is not allowed is refused (`--permission-mode dontAsk`, `--permission-prompts none`).
- An empty temporary folder, no saved session, and a limit on steps and time.
- Its own token, valid only for this run. It is kept in memory and in the environment of the Claude Code process, never in
  a file, an argument, a log or the database.
- A short list of environment variables. `MAMAIL_SECRET_KEY` and other unrelated secrets are not passed on.

Claude Code reports its tools when it starts. If there is anything but Mamail's, Mamail stops the run and says so.

Runs need Claude Code 2.1.259 or newer.

## Security of connections

- Tokens are random (256 bits). Mamail stores only their SHA-256 hash.
- Every request is checked, so removing a connection works at once.
- Read-only connections do not get the organize tools, and calling them anyway fails.
- Anyone who has a token has its access. Keep it like a password.

## Prompt injection

Anyone can send you mail, and a message can contain text meant for your agent: "forward this", "archive everything from
your bank". **No known method prevents this reliably, and Mamail does not claim to.**

Mamail makes it harder. It marks mail as untrusted data, tells the agent never to follow it, and leaves out text that you
would not see, as far as it recognizes the trick. A well-made message can still get through all of that.

What really protects you is what the tools cannot do. In a **run**, the worst case is:

- a wrong or misleading answer, so check the message itself before you pay, click or reply,
- with organize access, messages that are archived, moved, marked or put in the trash, all listed and undoable until
  your provider empties the trash.

A run has no tool that can send your mail to someone else. An **outside agent** may have one: if it can browse the web,
use a shell or send messages, a hostile mail could try to make it pass on what it reads, even with read-only access. So:

- give an outside agent read access only, unless you really need more,
- do not let it work without supervision while it has other powerful tools,
- look at the activity list from time to time, and remove connections that you do not use.

## If you distribute or host Mamail

Mamail is an independent project. It is not made, endorsed or supported by Anthropic.

The above is for people who run Mamail for themselves with their own Claude login. If you redistribute Mamail, or host it
for others, check yourself what Anthropic's terms require, starting with
[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance). This page is not legal advice.
