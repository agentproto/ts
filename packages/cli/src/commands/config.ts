/**
 * `agentproto config <get|set|unset|edit|show> [args]`
 *
 * Hand-editable defaults at `~/.agentproto/config.json`. Sub-verbs:
 *
 *   show               dump the whole config (pretty JSON)
 *   get <key>          read one dot-notation key
 *   set <key> <value>  write one key. Value parsed as JSON when valid,
 *                      otherwise stored as a string. Arrays accept a
 *                      comma-separated form (`a,b,c`) for convenience.
 *   unset <key>        delete one key
 *   edit               open the file in $EDITOR (or vi)
 *   path               print the config file path (scripting helper)
 *
 * The daemon reads this file at boot — `serve` falls back to these
 * values when neither CLI flags nor env vars supply one. CLI flags
 * still win, so a config can hold sensible defaults without locking
 * out one-off overrides.
 */

import { parseArgs } from "node:util"
import { spawn } from "node:child_process"
import {
  loadConfig,
  ConfigUnreadableError,
  ConfigLockError,
  ConfigChangedError,
  updateConfig,
  getConfigKey,
  setConfigKey,
  CONFIG_FILE_PATH,
} from "@agentproto/runtime/config"
import { findConfigKey, validateConfigKeyType } from "@agentproto/runtime/config-schema"
import { DEVICE_SPAWN_ALLOW_KEY, touchesDeviceSpawnAllow } from "@agentproto/runtime"
import { writeDeviceSpawnSetting } from "./device-spawn-config.js"

const USAGE = `agentproto config: manage ~/.agentproto/config.json

Usage:
  agentproto config show                 dump the full config as JSON
  agentproto config path                 print the config file path
  agentproto config get <key>            read one dot-notation key
  agentproto config set <key> <value>    write a key (JSON-parsed when valid)
  agentproto config unset <key>          delete a key
  agentproto config edit                 open the file in $EDITOR (not under the write lock: see below)

Examples:
  agentproto config set daemon.port 18791
  agentproto config set daemon.allowedOrigins https://example.com,https://app.example.com
  agentproto config set tunnel.host wss://example.com/api/v1/agentproto/tunnel
  agentproto config get daemon.port

The other writers (set, unset, and the daemon's own tools) take a lock on the file, so they never overwrite one another. \`edit\` does not: your editor
writes the whole file when it saves, so a change another command made while the editor was open is lost. Prefer set|unset for a single key.
`

export async function runConfig(args: readonly string[]): Promise<number> {
  try {
    return await runConfigInner(args)
  } catch (err) {
    // A config.json that exists but cannot be read is never rewritten from `{}`: say so, change nothing.
    if (err instanceof ConfigUnreadableError || err instanceof ConfigLockError || err instanceof ConfigChangedError) {
      process.stderr.write(`agentproto config: ${err.message}\n`)
      return 1
    }
    throw err
  }
}

async function runConfigInner(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stdout.write(USAGE)
    return args.length === 0 ? 2 : 0
  }
  const sub = args[0]
  const rest = args.slice(1)
  switch (sub) {
    case "show":
      return runShow(rest)
    case "path":
      return runPath()
    case "get":
      return runGet(rest)
    case "set":
      return runSet(rest)
    case "unset":
      return runUnset(rest)
    case "edit":
      return runEdit()
    default:
      process.stderr.write(
        `agentproto config: unknown sub-verb "${sub}".\n\n${USAGE}`,
      )
      return 2
  }
}

async function runShow(args: readonly string[]): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    allowPositionals: false,
    strict: true,
    options: { json: { type: "boolean" } },
  })
  void values // json is the only output today, accept flag for forward-compat
  const cfg = await loadConfig()
  process.stdout.write(JSON.stringify(cfg, null, 2) + "\n")
  return 0
}

async function runPath(): Promise<number> {
  process.stdout.write(CONFIG_FILE_PATH() + "\n")
  return 0
}

async function runGet(args: readonly string[]): Promise<number> {
  const key = args[0]
  if (!key) {
    process.stderr.write(
      "agentproto config get: missing key.\n  Try: agentproto config get daemon.port\n",
    )
    return 2
  }
  const cfg = await loadConfig()
  const val = getConfigKey(cfg, key)
  if (val === undefined) {
    process.stderr.write(`agentproto config get: "${key}" not set\n`)
    return 1
  }
  process.stdout.write(JSON.stringify(val, null, 2) + "\n")
  return 0
}

async function runSet(args: readonly string[]): Promise<number> {
  const [key, ...valueParts] = args
  if (!key || valueParts.length === 0) {
    process.stderr.write(
      "agentproto config set: missing key and/or value.\n" +
        '  Try: agentproto config set daemon.port 18791\n' +
        '       agentproto config set daemon.allowedOrigins https://example.com,https://x.com\n',
    )
    return 2
  }
  // Joined back so `set key 1 2 3` (whitespace-split argv) becomes
  // "1 2 3" as a string — caller can quote at the shell to control.
  const raw = valueParts.join(" ")
  // An environment variable is always text: `daemon.env.FLAG 1` must not be
  // stored as a number, which the service definition would then drop.
  const isEnvVar = key.startsWith("daemon.env.")
  const parsed = isEnvVar ? raw : parseValue(raw)

  // Type-only validation. `writable` (secret / lockout) is a policy for the
  // future MCP/app config_set surface — the CLI is the owner's own escape
  // hatch and is exempt from it entirely; see `validateConfigKeyType`'s doc.
  const entry = findConfigKey(isEnvVar ? "daemon.env" : key)
  const validation = validateConfigKeyType(key, parsed)
  if (!validation.ok) {
    process.stderr.write(`agentproto config set: ${validation.error}\n`)
    return 2
  }
  if (key === DEVICE_SPAWN_ALLOW_KEY && typeof parsed === "boolean") {
    return writeDeviceSpawnSetting({ value: parsed }, "agentproto config set")
  }
  if (touchesDeviceSpawnAllow(key)) {
    process.stderr.write(`Change ${DEVICE_SPAWN_ALLOW_KEY} directly with operator proof.\n`)
    return 2
  }
  if (!entry) {
    process.stderr.write(
      `agentproto config set: "${key}" is not a known config key; writing it anyway.\n`,
    )
  } else if (entry.secret) {
    process.stderr.write(
      `agentproto config set: note: "${key}" is a secret field; consider an auth profile instead of config.json.\n`,
    )
  }

  await updateConfig(cfg => ({ config: setConfigKey(cfg, key, parsed), value: undefined }))
  process.stdout.write(
    `agentproto config: set ${key} = ${JSON.stringify(parsed)}\n` +
      `  (${CONFIG_FILE_PATH()})\n`,
  )
  return 0
}

async function runUnset(args: readonly string[]): Promise<number> {
  const key = args[0]
  if (!key) {
    process.stderr.write(
      "agentproto config unset: missing key.\n  Try: agentproto config unset tunnel.host\n",
    )
    return 2
  }
  if (key === DEVICE_SPAWN_ALLOW_KEY) return writeDeviceSpawnSetting({ unset: true }, "agentproto config unset")
  if (touchesDeviceSpawnAllow(key)) {
    process.stderr.write(`Change ${DEVICE_SPAWN_ALLOW_KEY} directly with operator proof.\n`)
    return 2
  }
  // No writability gate here either (see `runSet`'s comment) — `writable`
  // is a future MCP/app config_set policy, not a CLI one.
  const entry = findConfigKey(key)
  if (entry?.secret) {
    process.stderr.write(`agentproto config unset: note: "${key}" is a secret field.\n`)
  }

  const wasSet = await updateConfig(cfg => (getConfigKey(cfg, key) === undefined ? { value: false } : { config: setConfigKey(cfg, key, undefined), value: true }))
  if (!wasSet) {
    process.stderr.write(`agentproto config unset: "${key}" not set\n`)
    return 0
  }
  process.stdout.write(`agentproto config: unset ${key}\n`)
  return 0
}

async function runEdit(): Promise<number> {
  // First make sure the file exists — a non-existent file would fail
  // to open in some editors. updateConfig() with the current state is
  // a no-op write that materializes the file when missing.
  await updateConfig((cfg) => ({ config: cfg, value: undefined }))
  // The editor writes the whole file itself, minutes later: it cannot hold the write lock that long (every other writer would be refused meanwhile).
  process.stderr.write(
    "agentproto config edit: the file is not locked while you edit it. A change another command makes meanwhile " +
      "(a revoke, `config set`, a slot swap) is overwritten when your editor saves. Prefer `agentproto config set|unset` for a single key.\n",
  )
  const editor = process.env.EDITOR ?? process.env.VISUAL ?? "vi"
  return new Promise<number>(resolve => {
    const child = spawn(editor, [CONFIG_FILE_PATH()], {
      stdio: "inherit",
    })
    child.on("error", err => {
      process.stderr.write(
        `agentproto config edit: failed to launch ${editor}: ${err.message}\n`,
      )
      resolve(1)
    })
    child.on("exit", code => resolve(code ?? 0))
  })
}

/**
 * Parse a value string with these rules, in order:
 *   1. `true`, `false`, `null`  → corresponding JSON literal
 *   2. valid JSON               → parsed (numbers, arrays, objects)
 *   3. comma in value           → split into array of trimmed strings
 *   4. otherwise                → raw string
 *
 * Rationale: people set `daemon.port 18791` and expect a number, set
 * `daemon.allowedOrigins https://a.com,https://b.com` and expect a
 * string array — those are the two common cases. Quoting tricks via
 * JSON-literal mode (`'["a","b"]'`) are the escape hatch.
 */
function parseValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  if (trimmed === "null") return null
  // JSON first — covers numbers, arrays, objects, quoted strings.
  if (/^[\d\[{"-]/.test(trimmed) || trimmed === "true" || trimmed === "false") {
    try {
      return JSON.parse(trimmed)
    } catch {
      // fall through
    }
  }
  // CSV → string array (only when there's at least one unquoted comma).
  if (trimmed.includes(",") && !trimmed.startsWith('"')) {
    return trimmed.split(",").map(s => s.trim()).filter(Boolean)
  }
  return trimmed
}
