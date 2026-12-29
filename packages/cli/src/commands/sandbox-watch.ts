/**
 * `agentproto sandbox watch` — the external watchdog of one cloud box. Runs on a machine OTHER than the
 * box (it must keep working when the box froze), detects a box that stopped answering, cold-restarts it,
 * and tells someone twice: down, then back. See `@agentproto/sandbox-e2b` (`watchdog/`).
 */
import { readFileSync } from "node:fs"
import { parseArgs } from "node:util"
import {
  WatchStore,
  allNotifiers,
  commandNotifier,
  defaultStateDir,
  e2bDriver,
  fileNotifier,
  runWatch,
  watchTick,
  MESSAGE_KEYS,
  type MessageKey,
  type Notifier,
} from "@agentproto/sandbox-e2b"
import { parseDuration } from "../util/duration.js"

export const WATCH_USAGE = `agentproto sandbox watch — external watchdog for one e2b box

Usage:
  agentproto sandbox watch <sandboxId> (--notify-command <cmd> | --notify-file <path>) --health-command <cmd> --history-command <cmd>
                           [--startup-command <cmd>] [--history-stamp-command <cmd>] [--box-hold-path <path>] [--interval <dur>] [--bad-limit <n>]
                           [--cooldown <dur>] [--resume-timeout <dur>] [--messages-file <path>] [--state-dir <dir>] [--once]
  agentproto sandbox watch hold <sandboxId> --for <dur> [--reason <text>] [--state-dir <dir>]
  agentproto sandbox watch release <sandboxId> [--state-dir <dir>]
  agentproto sandbox watch status <sandboxId> [--state-dir <dir>]
`

const E2B_KEY_HINT = "E2B_API_KEY must be set in this process's environment."

export async function runSandboxWatch(args: readonly string[]): Promise<number> {
  const sub = args[0]
  if (!sub) {
    process.stdout.write(WATCH_USAGE)
    return 0
  }
  if (sub === "hold" || sub === "release" || sub === "status") return runMarker(sub, args.slice(1))
  return runLoop(args)
}

function parse<T extends Record<string, { type: "string" | "boolean" }>>(args: readonly string[], options: T) {
  try {
    return parseArgs({
      args: [...args],
      allowPositionals: true,
      options: { ...options, help: { type: "boolean", short: "h" } as const },
    })
  } catch (e) {
    process.stderr.write(`agentproto sandbox watch: ${e instanceof Error ? e.message : String(e)}\n`)
    return undefined
  }
}

function runMarker(sub: "hold" | "release" | "status", args: readonly string[]): number {
  const parsed = parse(args, { for: { type: "string" }, reason: { type: "string" }, "state-dir": { type: "string" } })
  if (!parsed) return 2
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(WATCH_USAGE)
    return 0
  }
  const id = positionals[0]
  if (!id) {
    process.stderr.write(`agentproto sandbox watch ${sub}: <sandboxId> is required\n`)
    return 2
  }
  const store = new WatchStore(values["state-dir"] ?? defaultStateDir())
  if (sub === "status") {
    process.stdout.write(JSON.stringify({ state: store.load(id), hold: store.holdActive(id, Date.now()) ?? null }, null, 2) + "\n")
    return 0
  }
  if (sub === "release") {
    store.releaseHold(id)
    process.stdout.write(`hold released for ${id}\n`)
    return 0
  }
  if (!values.for) {
    process.stderr.write("agentproto sandbox watch hold: --for <dur> is required (a hold is never open-ended)\n")
    return 2
  }
  const d = parseDuration(values.for, "--for")
  if (!d.ok) {
    process.stderr.write(`${d.error}\n`)
    return 2
  }
  store.setHold(id, values.reason ?? "deliberate", Date.now() + d.ms)
  process.stdout.write(`hold set for ${id} until ${new Date(Date.now() + d.ms).toISOString()}\n`)
  return 0
}

async function runLoop(args: readonly string[]): Promise<number> {
  const parsed = parse(args, {
      "notify-command": { type: "string" },
      "notify-file": { type: "string" },
      "health-command": { type: "string" },
      "history-command": { type: "string" },
      "startup-command": { type: "string" },
      "history-stamp-command": { type: "string" },
      "box-hold-path": { type: "string" },
      interval: { type: "string" },
      "bad-limit": { type: "string" },
      cooldown: { type: "string" },
      "resume-timeout": { type: "string" },
      "messages-file": { type: "string" },
      "state-dir": { type: "string" },
      once: { type: "boolean" },
  })
  if (!parsed) return 2
  const { values, positionals } = parsed
  if (values.help) {
    process.stdout.write(WATCH_USAGE)
    return 0
  }
  const id = positionals[0]
  const fail = (m: string): number => (process.stderr.write(`agentproto sandbox watch: ${m}\n`), 2)
  if (!id) return fail("<sandboxId> is required")
  if (!values["notify-command"] && !values["notify-file"]) return fail("a notifier is required (--notify-command or --notify-file): the watchdog never runs silent")
  if (!values["health-command"] || !values["history-command"]) return fail("--health-command and --history-command are required (exit 0 = healthy / history present)")
  if (!process.env.E2B_API_KEY) return fail(E2B_KEY_HINT)
  const dur = (raw: string | undefined, flag: string, dflt: number): number | undefined => {
    if (raw === undefined) return dflt
    const d = parseDuration(raw, flag)
    if (!d.ok) {
      process.stderr.write(`${d.error}\n`)
      return undefined
    }
    return d.ms
  }
  const intervalMs = dur(values.interval, "--interval", 60_000)
  const cooldownMs = dur(values.cooldown, "--cooldown", 30 * 60_000)
  const resumeTimeoutMs = dur(values["resume-timeout"], "--resume-timeout", 60 * 60_000)
  if (intervalMs === undefined || cooldownMs === undefined || resumeTimeoutMs === undefined) return 2
  const badLimit = values["bad-limit"] ? Number(values["bad-limit"]) : 3
  if (!Number.isInteger(badLimit) || badLimit < 1) return fail("--bad-limit must be a positive integer")
  let messages: Partial<Record<MessageKey, string>> | undefined
  if (values["messages-file"]) {
    try {
      const raw: unknown = JSON.parse(readFileSync(values["messages-file"], "utf8"))
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("--messages-file: expected a JSON object keyed by message key")
      const bad = Object.entries(raw).find(([, v]) => typeof v !== "string")
      if (bad) return fail(`--messages-file: "${bad[0]}" must be a string`)
      const unknown = Object.keys(raw).find(k => !(MESSAGE_KEYS as readonly string[]).includes(k))
      if (unknown) return fail(`--messages-file: unknown key "${unknown}" (known keys: ${MESSAGE_KEYS.join(", ")})`)
      messages = raw as Partial<Record<MessageKey, string>>
    } catch (e) {
      return fail(`--messages-file: ${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const notifiers: Notifier[] = []
  if (values["notify-command"]) notifiers.push(commandNotifier(values["notify-command"]))
  if (values["notify-file"]) notifiers.push(fileNotifier(values["notify-file"]))
  const deps = {
    sandboxId: id,
    driver: e2bDriver({
      healthCommand: values["health-command"],
      historyCommand: values["history-command"],
      ...(values["history-stamp-command"] ? { stampCommand: values["history-stamp-command"] } : {}),
      ...(values["startup-command"] ? { startupCommand: values["startup-command"] } : {}),
      ...(values["box-hold-path"] ? { boxHoldPath: values["box-hold-path"] } : {}),
      resumeTimeoutMs,
    }),
    store: new WatchStore(values["state-dir"] ?? defaultStateDir()),
    notifier: allNotifiers(notifiers),
    cfg: { intervalMs, badLimit, cooldownMs, sleepGapMs: Math.max(150_000, intervalMs * 2.5) },
    ...(messages ? { messages } : {}),
    log: (l: string) => process.stderr.write(`${new Date().toISOString()} ${l}\n`),
  }
  if (values.once) {
    const r = await watchTick(deps)
    process.stdout.write(JSON.stringify(r) + "\n")
    return 0
  }
  const ac = new AbortController()
  const stop = () => ac.abort()
  const signals = ["SIGINT", "SIGTERM"] as const
  for (const signal of signals) process.on(signal, stop)
  try {
    process.stderr.write(`watching ${id} every ${intervalMs / 1000}s (down after ${badLimit} bad measurements, one restart per ${cooldownMs / 60_000} min)\n`)
    await runWatch(deps, { signal: ac.signal }).done
    return 0
  } finally {
    for (const signal of signals) process.off(signal, stop)
  }
}
