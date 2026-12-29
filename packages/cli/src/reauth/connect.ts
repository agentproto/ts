/**
 * `agentproto auth connect <start|status|input|cancel>`: a login run by the daemon
 * and followed without a terminal. A thin client of the daemon's `/auth/logins`
 * routes, so a script, a page or a chat bot sees exactly the same steps.
 */

import { createInterface } from "node:readline"
import { setTimeout as sleep } from "node:timers/promises"
import { parseArgs } from "node:util"
import type { LoginOperationView } from "@agentproto/auth"
import { daemonFetch, discoverDaemon } from "../commands/_daemon-helpers.js"

export const CONNECT_USAGE = `agentproto auth connect — log an account in through the daemon, without a terminal

Usage:
  agentproto auth connect start <profile|parent> [--codex-home <dir>] [--replace] [--wait] [--json]
  agentproto auth connect status [<id>] [--json]
  agentproto auth connect input <id> [--json]     (reads the code on stdin)
  agentproto auth connect cancel <id> [--json]

The daemon runs the provider's own login program on its machine. \`start\` returns
at once; \`status\` shows the link and the code to enter from any device, then the
outcome: succeeded, expired, cancelled or failed. When the provider's page gives a
code to bring back (Claude), hand it over with \`input\`. No token is ever shown.

  --codex-home <dir>  (parent "codex" only) log in to this Codex directory, one
                      per ChatGPT workspace. Then point a profile at it with
                      \`auth profile create … --source codex --codex-home <dir>\`.
  --replace           replace what is already stored there. Without it, \`start\`
                      refuses. For Codex, the old login stays until the new one
                      is checked; Claude Code replaces it as soon as it accepts the code.
  --wait              follow the operation until it is over.

Exit codes: 0 ok, 1 refused, failed, expired or no daemon, 2 usage error.
`

const POLL_MS = 1_500
const out = (s: string) => void process.stdout.write(s)
const err = (s: string) => void process.stderr.write(s)

const isOver = (l: LoginOperationView) => ["succeeded", "expired", "cancelled", "failed"].includes(l.state)

export function describeLogin(login: LoginOperationView): string {
  const lines = [`${login.id}  ${login.displayName}${login.profile ? ` (profile ${login.profile})` : ""}: ${login.state}`]
  if (login.prompt) {
    lines.push(`  link: ${login.prompt.url}`)
    if (login.prompt.userCode) lines.push(`  code: ${login.prompt.userCode}`)
    if (login.expiresAt) lines.push(`  valid until ${login.expiresAt}`)
    lines.push(`  ${login.prompt.instructions}`)
    if (login.prompt.expectsInput) lines.push(`  then: agentproto auth connect input ${login.id}`)
  }
  if (login.notice) lines.push(`  note: ${login.notice}`)
  if (login.error) lines.push(`  ${login.error.code}: ${login.error.message}`)
  if (login.result) {
    const { account, loginExpiresAt, checked, notChecked, sideEffects } = login.result
    const who = account.label ?? account.id
    if (who) lines.push(`  account: ${who}`)
    if (loginExpiresAt) lines.push(`  login expires ${loginExpiresAt}`)
    for (const c of checked) lines.push(`  checked:     ${c}`)
    for (const c of notChecked) lines.push(`  not checked: ${c}`)
    for (const c of sideEffects) lines.push(`  side effect: ${c}`)
  }
  return `${lines.join("\n")}\n`
}

/** The code, on stdin so that it stays out of the shell history and the process list. */
async function readCode(): Promise<string> {
  if (process.stdin.isTTY) err("Paste the code the page shows, then Enter: ")
  const lines = createInterface({ input: process.stdin, terminal: false })
  for await (const line of lines) if (line.trim() !== "") return line.trim()
  return ""
}

class DaemonRefusal extends Error {}

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const { found } = await discoverDaemon()
  if (!found) throw new DaemonRefusal("no daemon is running here: start one with `agentproto serve`, or use `agentproto auth reauth`")
  const res = await daemonFetch(`${found.url}/auth/logins${path}`, {
    method,
    headers: {
      ...(found.token ? { authorization: `Bearer ${found.token}` } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const answer = (await res.json().catch(() => ({}))) as { error?: string; message?: string; loginId?: string; path?: string }
  if (res.ok) return answer
  // A daemon older than this command has no such route: its answer names the path.
  if (res.status === 404 && (answer.path !== undefined || (answer.error !== "not_found" && answer.error !== "unknown_target"))) {
    throw new DaemonRefusal("this daemon cannot run logins: update agentproto and restart it")
  }
  throw new DaemonRefusal(
    `${answer.message ?? answer.error ?? `HTTP ${res.status}`}` +
      (answer.loginId ? ` (${answer.loginId})` : "") +
      (answer.error === "login_exists" ? " Pass --replace." : ""),
  )
}

const login = async (method: string, path: string, body?: unknown) =>
  ((await call(method, path, body)) as { login: LoginOperationView }).login

export async function runAuthConnect(args: readonly string[]): Promise<number> {
  const [verb, ...rest] = args
  const usage = (message: string) => {
    err(`agentproto auth connect: ${message}\n\n${CONNECT_USAGE}`)
    return 2
  }
  const { values, positionals } = parseArgs({
    args: rest,
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: "boolean" },
      ...(verb === "start"
        ? { "codex-home": { type: "string" }, replace: { type: "boolean" }, wait: { type: "boolean" } }
        : {}),
    } as {
      json: { type: "boolean" }
      "codex-home": { type: "string" }
      replace: { type: "boolean" }
      wait: { type: "boolean" }
    },
  })
  const show = (l: LoginOperationView) => out(values.json ? `${JSON.stringify(l)}\n` : describeLogin(l))
  const [arg] = positionals
  try {
    if (verb === "status" && positionals.length === 0) {
      const { logins } = (await call("GET", "")) as { logins: LoginOperationView[] }
      if (values.json) out(`${JSON.stringify({ logins })}\n`)
      else out(logins.length === 0 ? "No login in progress or recently finished.\n" : logins.map(describeLogin).join(""))
      return 0
    }
    if (positionals.length !== 1 || arg === undefined) return usage("expected `start <profile|parent>`, `status [<id>]`, `input <id>` or `cancel <id>`.")
    if (verb === "status") {
      show(await login("GET", `/${encodeURIComponent(arg)}`))
      return 0
    }
    if (verb === "input") {
      const text = await readCode()
      if (text === "") return usage("no code on stdin.")
      show(await login("POST", `/${encodeURIComponent(arg)}/input`, { text }))
      return 0
    }
    if (verb === "cancel") {
      show(await login("DELETE", `/${encodeURIComponent(arg)}`))
      return 0
    }
    if (verb !== "start") return usage(`unknown subcommand '${verb}'.`)

    let current = await login("POST", "", {
      target: arg,
      ...(values["codex-home"] !== undefined ? { codexHome: values["codex-home"] } : {}),
      ...(values.replace ? { replace: true } : {}),
    })
    show(current)
    if (!values.wait) return 0
    while (!isOver(current)) {
      await sleep(POLL_MS)
      const next = await login("GET", `/${encodeURIComponent(current.id)}`)
      if (next.state !== current.state) show(next)
      current = next
    }
    return current.state === "succeeded" ? 0 : 1
  } catch (e) {
    if (!(e instanceof DaemonRefusal)) throw e
    err(`agentproto auth connect: ${e.message}\n`)
    return 1
  }
}
