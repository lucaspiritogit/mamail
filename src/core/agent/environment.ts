import type { Environment } from './executable'

/** The run token travels in this variable. The MCP config only names it, so it is in no file and in no argument. */
export const TOKEN_VARIABLE = 'MAMAIL_RUN_ACCESS'

/** What a program needs to run, find the user's files and reach the network. */
const SYSTEM = new Set(
  (
    'PATH PATHEXT HOME USER LOGNAME USERNAME USERPROFILE USERDOMAIN HOMEDRIVE HOMEPATH APPDATA LOCALAPPDATA PROGRAMDATA ' +
    'PROGRAMFILES PROGRAMFILES(X86) COMMONPROGRAMFILES PROGRAMW6432 ALLUSERSPROFILE PUBLIC SYSTEMROOT SYSTEMDRIVE WINDIR ' +
    'COMSPEC OS COMPUTERNAME NUMBER_OF_PROCESSORS PROCESSOR_ARCHITECTURE TEMP TMP TMPDIR LANG LANGUAGE TZ SHELL TERM ' +
    'HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY NODE_EXTRA_CA_CERTS NODE_USE_SYSTEM_CA SSL_CERT_FILE SSL_CERT_DIR ' +
    'DBUS_SESSION_BUS_ADDRESS DISABLE_TELEMETRY DO_NOT_TRACK DISABLE_ERROR_REPORTING DISABLE_AUTOUPDATER DISABLE_UPDATES'
  ).split(' ')
)

/**
 * Settings and logins of Claude Code itself, including Bedrock, Google Cloud and Foundry. They are passed on by name:
 * Mamail does not look at the values, and must not leave out a way to log in.
 */
const CLAUDE = /^(?:ANTHROPIC_|CLAUDE_|AWS_|GOOGLE_|GCLOUD_|CLOUDSDK_|CLOUD_ML_|VERTEX_|AZURE_|XDG_|LC_)/

/** These would switch off subscription logins or Mamail's server, or tie the run to a session around Mamail. */
const DROPPED = new Set([
  'CLAUDE_CODE_SIMPLE',
  'CLAUDE_CODE_SAFE_MODE',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_SESSION_ID',
  TOKEN_VARIABLE
])

/** The environment for Claude Code: a list of what is allowed, so that MAMAIL_SECRET_KEY and other secrets stay here. */
export function claudeEnvironment(source: Environment): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [name, value] of Object.entries(source)) {
    const upper = name.toUpperCase()
    if (value !== undefined && !DROPPED.has(upper) && (SYSTEM.has(upper) || CLAUDE.test(upper))) env[name] = value
  }
  // Mamail's own address must not go through a proxy.
  const direct = Object.entries(env).find(([name]) => name.toUpperCase() === 'NO_PROXY')?.[1]
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'NO_PROXY') delete env[name]
  env.NO_PROXY = [direct, '127.0.0.1', 'localhost', '[::1]'].filter(Boolean).join(',')

  return {
    ...env,
    // Mail tools of the user's claude.ai account do not belong in a Mamail run.
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    // Mamail's tools are few: load them at once instead of adding a tool to search for them.
    ENABLE_TOOL_SEARCH: 'false',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1'
  }
}
