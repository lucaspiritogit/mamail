# Architecture

One mail core, two ways to reach it, and one MCP endpoint for agents.

| Folder | Role |
|---|---|
| `src/shared` | Types and the API contract (`MamailApi`, `API_METHODS`) |
| `src/core` | Accounts, sync, mail actions, search, agent runs. No Electron, no HTTP |
| `src/mcp` | MCP tools on top of the core |
| `src/server` | HTTP server: login, API, events, web client, `/mcp` |
| `src/main`, `src/preload` | Electron shell: its own core on this computer, or a window onto a Mamail server |
| `src/renderer` | Interface, the same code for web and desktop |

## Rules

- **One contract.** IPC and HTTP expose the same `MamailApi` methods through one dispatcher (`src/core/api.ts`).
- **One owner.** A server belongs to one person. There are no multi-user accounts.
- **Loopback by default.** The server listens on 127.0.0.1. HTTPS comes from a reverse proxy.
- **Reversible actions only.** Agents and users can mark, star, archive, move and trash. Every change is logged and can
  be undone. Nothing deletes mail for good; only a draft of Mamail itself can be discarded.
- **Only a person sends mail.** Sending is not in the MCP tools and has no path from `src/mcp` or `src/core/agent`,
  and agents cannot read drafts either. A mail waits a few seconds before it leaves and can be cancelled.
- **Never send twice.** A draft is claimed in the database before SMTP starts. If the result is unknown, the draft says so
  and a person decides. Nothing is sent again by itself, also not after a restart.
- **Mail is hostile input, also for agents.** A message can try to give instructions to an agent. Therefore an agent
  gets only Mamail's tools during a run: no shell, files or web. Outside agents are read-only unless the owner
  chooses otherwise.
- **Claude's login stays with Claude Code.** Mamail starts the unmodified Claude Code that the owner installed and
  logged in to (`claude`, or `claude setup-token` with `CLAUDE_CODE_OAUTH_TOKEN` in the environment). Mamail never
  asks for, reads, stores or logs that login, and does not ship Claude Code. API keys work too.
