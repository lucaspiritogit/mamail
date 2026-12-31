#!/usr/bin/env node
// Stands in for Claude Code. What it does is in mode.txt next to it; what it was given goes to record.json.
import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const folder = dirname(fileURLToPath(import.meta.url))
const mode = readFileSync(join(folder, 'mode.txt'), 'utf8').trim()
const args = process.argv.slice(2)
const say = (message) => process.stdout.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`)

if (args[0] === '--version') {
  say(mode === 'old' ? '2.0.5 (Claude Code)' : '2.1.358 (Claude Code)')
  process.exit(0)
}
if (args[0] === 'auth') {
  const loggedIn = mode !== 'logged-out'
  say({ loggedIn, email: 'owner@example.org' })
  process.exit(loggedIn ? 0 : 1)
}

let stdin = ''
for await (const chunk of process.stdin) stdin += chunk

const option = (name) => args[args.indexOf(name) + 1]
const config = readFileSync(option('--mcp-config'), 'utf8')
const { url, headers } = JSON.parse(config).mcpServers.mamail
const authorization = headers.Authorization.replace(/\$\{(\w+)\}/g, (_, name) => process.env[name] ?? '')
writeFileSync(
  join(folder, 'record.json'),
  JSON.stringify({
    args, stdin, config, authorization, env: process.env, cwd: process.cwd(), files: readdirSync(process.cwd()),
    system: readFileSync(option('--system-prompt-file'), 'utf8')
  })
)

async function rpc(method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  const text = await response.text()
  return JSON.parse(text.startsWith('{') ? text : /^data: (.*)$/m.exec(text)[1])
}

const init = (tools, servers = [{ name: 'mamail', status: 'connected' }]) =>
  say({ type: 'system', subtype: 'init', tools, mcp_servers: servers })
const result = (fields) => say({ type: 'result', subtype: 'success', is_error: false, result: '', ...fields })
const mine = ['mcp__mamail__list_accounts', 'mcp__mamail__read_message']

switch (mode) {
  case 'success': {
    const { result: listed } = await rpc('tools/list', {})
    const names = listed.tools.map(({ name }) => `mcp__mamail__${name}`)
    init(names)
    say('this is not JSON')
    say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: names[0] }] } })
    // A long line in pieces, with a character that is cut in half.
    const line = Buffer.from(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: `Tools: ${names.length} \u00f1` })}\n`)
    const middle = line.indexOf(0xc3) + 1
    process.stdout.write(line.subarray(0, middle))
    await new Promise((resolve) => setTimeout(resolve, 50))
    process.stdout.write(line.subarray(middle))
    break
  }
  case 'logged-out':
    init(mine)
    say({ type: 'assistant', error: 'authentication_failed', message: { content: [] } })
    result({ is_error: true, result: 'Not logged in \u00b7 Please run /login' })
    process.exitCode = 1
    break
  case 'limit':
    init(mine)
    result({ is_error: true, result: "You've hit your session limit \u00b7 resets 3:45pm" })
    process.exitCode = 1
    break
  case 'extra-tool':
    init([...mine, 'Bash'])
    setTimeout(() => writeFileSync(join(folder, 'went-on'), ''), 3000)
    break
  case 'extra-server':
    init(mine, [{ name: 'mamail', status: 'connected' }, { name: 'other', status: 'connected' }])
    setTimeout(() => {}, 60_000)
    break
  case 'late-tool':
    init(mine)
    say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'WebFetch' }] } })
    setTimeout(() => {}, 60_000)
    break
  case 'no-mamail':
    init([], [{ name: 'mamail', status: 'failed' }])
    setTimeout(() => {}, 60_000)
    break
  case 'no-init':
    result({ result: 'unchecked answer' })
    break
  case 'turns':
    init(mine)
    result({ subtype: 'error_max_turns', is_error: true })
    process.exitCode = 1
    break
  case 'crash':
    init(mine)
    process.exitCode = 3
    break
  case 'unknown-option':
    process.stderr.write("error: unknown option '--restricted'\n")
    process.exitCode = 1
    break
  case 'leak':
    init(mine)
    result({ is_error: true, result: `Bad header ${authorization} and sk-ant-oat01-abc` })
    break
  case 'hang': {
    init(mine)
    // A child of its own, to see that the whole tree is stopped.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'inherit' })
    writeFileSync(join(folder, 'child.txt'), String(child.pid))
    setTimeout(() => {}, 60_000)
    break
  }
  default:
    if (!existsSync(join(folder, mode))) throw new Error(`Unknown mode ${mode}`)
}
