/**
 * `agentproto reach` — connect a messaging bot to this daemon from the
 * terminal, read connection status and send a test card.
 *
 *   connect <kind> [--timeout <seconds>]  masked proof prompt, pairing code,
 *                                         wait for the test card answer
 *   status [--json]                       durable connections, storage and state
 *   test <id> [--timeout <seconds>] [--json]
 *                                         send a new test card to a saved
 *                                         connection and wait for its answer
 *
 * All calls go to the local daemon over the authenticated loopback route
 * (`/reach/connect*`, `/reach/connections*`). The proof is read at a masked
 * terminal prompt only: a non-terminal connect is refused before any proof is
 * read. The proof never goes into arguments, output or logs.
 */

import { parseArgs } from "node:util"
import {
  describeDaemonError,
  discoverDaemon,
  httpGetJson,
  httpPostJson,
  printNoDaemonError,
} from "./_daemon-helpers.js"
import { promptBoolean, promptString } from "../lib/setup-prompts.js"

const USAGE = `agentproto reach — connect messaging bots to this daemon

Usage:
  agentproto reach connect <kind> [--timeout <seconds>] [--accept-plaintext-storage]
  agentproto reach status [--json]
  agentproto reach test <id> [--timeout <seconds>] [--json]
  agentproto reach --help

  connect  Prompt for the bot credential at a hidden terminal prompt (a
           masked prompt needs a terminal; a non-interactive connect is
           refused before anything is read), verify the bot with the local
           daemon, print the one-time six-digit pairing code to send in a
           private chat with the bot, then wait for a button press on the
           test card. The code is a one-time bearer code: keep it private.
           Supported kinds: telegram.
           On a host without an encrypted secret store (the Linux 0600 file
           fallback) the command asks whether to continue, default no, before
           any pairing code is generated. --accept-plaintext-storage answers
           that question up front; without it the answer defaults to no.
  status   List saved connections with their real secret-storage backend
           (the Linux file fallback is reported unencrypted), reception
           state and last completed test.
  test     Send a new test card to a saved connection and wait for its
           answer. The credential is read from the secret store again, never
           from a flag or an argument.
`

const PROOF_PROMPTS: Record<string, string> = {
  telegram: "Telegram bot token from @BotFather",
}

const CONNECT_WAIT_CAP_MS = 20 * 60_000
const TEST_WAIT_CAP_MS = 10 * 60_000
const POLL_INTERVAL_MS = 500
const REQUEST_TIMEOUT_MS = 10_000

interface ReachProgress {
  id: string
  kind?: string
  status: string
  error?: string
  expiresAt?: string
  connectionId?: string
  bot?: { id: string; username?: string; name?: string }
  test?: { state: string; answer?: string; answeredAt?: string; error?: string }
  message?: string
}

interface ReachConnectInitial {
  id: string
  kind: string
  pairingCode: string
  expiresAt: string
  bot?: { id: string; username?: string; name?: string }
  storage?: { id: string; label: string; osEncrypted: boolean }
}

interface ReachConnectionRow {
  id: string
  kind: string
  bot?: { id: string; username?: string; name?: string }
  chatId?: string
  senderId?: string
  storage?: { id: string; label: string; osEncrypted: boolean }
  state: string
  error?: string
  lastTest?: { testId: string; status: string; answer?: string; answeredAt?: string; error?: string }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function formatError(code: string | undefined, context: "connect" | "test"): string {
  switch (code) {
    case "daemon_restarted":
      return context === "connect"
        ? "the daemon restarted; the in-progress pairing and test expired. Run `agentproto reach connect <kind>` again."
        : "the daemon restarted; the in-progress test expired. Run `agentproto reach test <id>` again."
    case "proof_refused":
      return "the provider refused the credential; check it and try again"
    case "webhook_active":
      return "this bot has an active webhook; remove it or use a different bot"
    case "poll_conflict":
      return "another reader is already polling this bot; use a bot dedicated to one reader"
    case "bind_locked":
      return "too many wrong codes; run the command again to get a new code"
    case "expired":
      return "the pairing or test expired; run the command again"
    case "secret_unreadable":
      return "the saved secret could not be read"
    case "secret_write_failed":
      return "the secret could not be saved"
    case "storage_unsupported":
      return "no supported secret storage on this host"
    case "plaintext_storage_required":
      return "no encrypted secret storage on this host; rerun and accept plaintext storage (--accept-plaintext-storage) or decline"
    case "storage_changed":
      return "secret storage changed after the pairing code was generated; run the command again"
    case "storage_cleanup_pending":
      return "a previous secret could not be removed yet; retry later"
    case "store_locked":
      return "another process holds the reach connection store"
    case "cancelled":
      return "the operation was cancelled by a shutdown"
    case "already_connected":
      return "this bot is already connected to this daemon"
    case "send_failed":
      return "the test card could not be sent"
    case "not_found":
      return "not found"
    case "unknown_kind":
      return "unknown connection kind"
    case "network_error":
      return "the provider could not be reached"
    default:
      return code ?? "the request failed"
  }
}

function parseTimeout(values: { timeout?: string }, fallbackMs: number): number | undefined {
  if (values.timeout === undefined) return fallbackMs
  const seconds = Number(values.timeout)
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined
  return Math.min(Math.round(seconds * 1000), fallbackMs)
}

function daemonErrorCode(err: unknown): string | undefined {
  const message = err instanceof Error ? err.message : String(err)
  const match = /^HTTP \d{3}:\s*([\s\S]*)$/.exec(message)
  if (!match) return undefined
  try {
    const body = JSON.parse(match[1]!.trim()) as { error?: unknown }
    return typeof body.error === "string" ? body.error : undefined
  } catch {
    return undefined
  }
}

async function waitForProgress(
  baseUrl: string,
  token: string | undefined,
  id: string,
  deadlineOf: () => number,
  onProgress: (progress: ReachProgress) => void,
): Promise<ReachProgress | { error: "timeout" }> {
  for (;;) {
    const remaining = deadlineOf() - Date.now()
    if (remaining <= 0) return { error: "timeout" }
    try {
      const progress = await httpGetJson<ReachProgress>(
        `${baseUrl}/reach/connect/${encodeURIComponent(id)}`,
        {
          token,
          signal: AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, Math.max(1000, remaining))),
        },
      )
      onProgress(progress)
      if (progress.status === "completed" || progress.status === "failed") return progress
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (/^HTTP 4\d\d:/.test(message)) throw err
      // Daemon offline or transient error: keep waiting until the deadline.
    }
    const left = deadlineOf() - Date.now()
    if (left <= 0) return { error: "timeout" }
    await sleep(Math.min(POLL_INTERVAL_MS, left))
  }
}

function printProgressFailure(progress: ReachProgress | { error: "timeout" }, context: "connect" | "test"): void {
  if ("error" in progress && progress.error === "timeout") {
    process.stderr.write(
      `agentproto reach ${context}: timed out waiting for the daemon or the test card answer.\n`,
    )
    return
  }
  const code = (progress as ReachProgress).error ?? (progress as ReachProgress).test?.error
  process.stderr.write(`agentproto reach ${context}: ${formatError(code, context)}\n`)
}

export async function runReach(args: readonly string[]): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(USAGE)
    return 0
  }
  const sub = args[0]
  switch (sub) {
    case "connect":
      return runConnect(args.slice(1))
    case "status":
      return runStatus(args.slice(1))
    case "test":
      return runTest(args.slice(1))
    case undefined:
      process.stdout.write(USAGE)
      return 0
    default:
      process.stderr.write(
        `agentproto reach: unknown subcommand "${sub}"\n  Known: connect | status | test\n`,
      )
      return 2
  }
}

async function runConnect(args: readonly string[]): Promise<number> {
  let values: { timeout?: string; "accept-plaintext-storage"?: boolean }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        timeout: { type: "string" },
        "accept-plaintext-storage": { type: "boolean" },
      },
    })
    values = parsed.values
    positionals = parsed.positionals
  } catch {
    process.stderr.write(USAGE)
    return 2
  }
  const kind = positionals[0]
  if (!kind || positionals.length !== 1) {
    process.stderr.write(USAGE)
    return 2
  }
  const timeoutMs = parseTimeout(values, CONNECT_WAIT_CAP_MS)
  if (timeoutMs === undefined) {
    process.stderr.write("agentproto reach connect: --timeout must be a positive number of seconds\n")
    return 2
  }
  // Refuse a non-interactive connect before any proof is read.
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    process.stderr.write(
      "agentproto reach connect: a terminal is required for the masked credential prompt; " +
        "run this command from a terminal.\n",
    )
    return 2
  }

  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto reach connect")
    return 2
  }
  const found = report.found
  const prompt = PROOF_PROMPTS[kind] ?? `${kind} credential`
  let proof: string
  try {
    proof = (await promptString(prompt, { masked: true })).trim()
  } catch (err) {
    process.stderr.write(
      `agentproto reach connect: ${err instanceof Error && err.message === "cancelled" ? "cancelled" : "could not read the credential"}\n`,
    )
    return 1
  }
  if (!proof) {
    process.stderr.write("agentproto reach connect: no credential entered\n")
    return 2
  }

  let acceptPlaintext = values["accept-plaintext-storage"] === true
  const postConnect = (accept: boolean): Promise<ReachConnectInitial> =>
    httpPostJson<ReachConnectInitial>(
      `${found.url}/reach/connect`,
      { kind, proof, ...(accept ? { acceptPlaintextStorage: true } : {}) },
      found.token,
      { signal: AbortSignal.timeout(30_000) },
    )

  let initial: ReachConnectInitial
  try {
    try {
      initial = await postConnect(acceptPlaintext)
    } catch (err) {
      if (acceptPlaintext || daemonErrorCode(err) !== "plaintext_storage_required") throw err
      let allow = false
      try {
        allow = await promptBoolean(
          "This host has no encrypted secret store. The bot token will be stored unencrypted in a 0600 file. Continue?",
          false,
        )
      } catch (promptErr) {
        process.stderr.write(
          `agentproto reach connect: ${promptErr instanceof Error && promptErr.message === "cancelled" ? "cancelled" : "could not read the answer"}\n`,
        )
        return 1
      }
      if (!allow) {
        process.stderr.write(
          "agentproto reach connect: plaintext storage declined; no pairing code was generated and nothing was saved.\n",
        )
        return 1
      }
      acceptPlaintext = true
      initial = await postConnect(true)
    }
  } catch (err) {
    process.stderr.write(
      `agentproto reach connect: ${describeDaemonError(err instanceof Error ? err.message : String(err))}\n`,
    )
    return 1
  }

  const botLabel = initial.bot?.username ? `@${initial.bot.username}` : initial.bot?.id ? `bot ${initial.bot.id}` : kind
  process.stdout.write(
    `Connecting ${kind} (${botLabel}).\n` +
      `Open your bot in Telegram and send this one-time pairing code in a private chat:\n\n` +
      `  ${initial.pairingCode}\n\n` +
      `This code is a one-time bearer code: keep it private and do not share it. It expires at ${initial.expiresAt}.\n`,
  )

  const startedAt = Date.now()
  const overallDeadline = startedAt + timeoutMs
  const expires = Date.parse(initial.expiresAt)
  let deadline = Math.min(overallDeadline, Number.isFinite(expires) ? expires + 5000 : overallDeadline)
  let announcedPaired = false
  try {
    const final = await waitForProgress(report.found.url, report.found.token, initial.id, () => deadline, progress => {
      if (progress.status === "paired") {
        // Pairing extends the session to a fresh test window.
        if (progress.expiresAt && Number.isFinite(Date.parse(progress.expiresAt))) {
          deadline = Math.min(overallDeadline, Date.parse(progress.expiresAt) + 5000)
        }
        if (!announcedPaired) {
          announcedPaired = true
          process.stdout.write("Paired. Press a button on the test card in Telegram.\n")
        }
      }
    })
    if ("error" in final) {
      printProgressFailure(final, "connect")
      return 1
    }
    if (final.status === "failed") {
      printProgressFailure(final, "connect")
      return 1
    }
    const answer = final.test?.answer ?? final.test?.state ?? "answered"
    process.stdout.write(`Test card answered: ${answer}\n`)
    if (final.connectionId) process.stdout.write(`Connection ${final.connectionId} saved.\n`)
    return 0
  } catch (err) {
    process.stderr.write(
      `agentproto reach connect: ${describeDaemonError(err instanceof Error ? err.message : String(err))}\n`,
    )
    return 1
  }
}

async function runStatus(args: readonly string[]): Promise<number> {
  let values: { json?: boolean }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: { json: { type: "boolean" } },
    })
    values = parsed.values
    positionals = parsed.positionals
  } catch {
    process.stderr.write(USAGE)
    return 2
  }
  if (positionals.length > 0) {
    process.stderr.write(USAGE)
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto reach status")
    return 2
  }
  let body: { connections?: ReachConnectionRow[] }
  try {
    body = await httpGetJson<{ connections?: ReachConnectionRow[] }>(
      `${report.found.url}/reach/connections`,
      { token: report.found.token, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    )
  } catch (err) {
    process.stderr.write(
      `agentproto reach status: ${describeDaemonError(err instanceof Error ? err.message : String(err))}\n`,
    )
    return 1
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify(body, null, 2)}\n`)
    return 0
  }
  const connections = body.connections ?? []
  if (connections.length === 0) {
    process.stdout.write("No connections.\n")
    return 0
  }
  for (const conn of connections) {
    const handle = conn.bot?.username ? `@${conn.bot.username}` : conn.kind
    process.stdout.write(`${conn.id}  ${conn.kind}  ${handle}\n`)
    if (conn.bot?.id) process.stdout.write(`  bot: ${conn.bot.id}\n`)
    if (conn.chatId || conn.senderId) {
      process.stdout.write(`  chat: ${conn.chatId ?? "?"}  sender: ${conn.senderId ?? "?"}\n`)
    }
    if (conn.storage) {
      const encrypted = conn.storage.osEncrypted ? "" : " (unencrypted)"
      process.stdout.write(`  storage: ${conn.storage.label}${encrypted}\n`)
    }
    const errorText = conn.error ? ` (${conn.error})` : ""
    process.stdout.write(`  state: ${conn.state}${errorText}\n`)
    if (conn.lastTest) {
      const answer = conn.lastTest.answer !== undefined ? ` "${conn.lastTest.answer}"` : ""
      const at = conn.lastTest.answeredAt ? ` at ${conn.lastTest.answeredAt}` : ""
      process.stdout.write(`  last test: ${conn.lastTest.status}${answer}${at}\n`)
    }
  }
  return 0
}

async function runTest(args: readonly string[]): Promise<number> {
  let values: { timeout?: string; json?: boolean }
  let positionals: string[]
  try {
    const parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: { timeout: { type: "string" }, json: { type: "boolean" } },
    })
    values = parsed.values
    positionals = parsed.positionals
  } catch {
    process.stderr.write(USAGE)
    return 2
  }
  const id = positionals[0]
  if (!id || positionals.length !== 1) {
    process.stderr.write(USAGE)
    return 2
  }
  const timeoutMs = parseTimeout({ ...(values.timeout !== undefined ? { timeout: values.timeout } : {}) }, TEST_WAIT_CAP_MS)
  if (timeoutMs === undefined) {
    process.stderr.write("agentproto reach test: --timeout must be a positive number of seconds\n")
    return 2
  }
  const report = await discoverDaemon()
  if (!report.found) {
    printNoDaemonError(report, "agentproto reach test")
    return 2
  }
  let started: { id: string; connectionId: string; kind: string; expiresAt: string }
  try {
    started = await httpPostJson<{ id: string; connectionId: string; kind: string; expiresAt: string }>(
      `${report.found.url}/reach/connections/${encodeURIComponent(id)}/test`,
      {},
      report.found.token,
      { signal: AbortSignal.timeout(30_000) },
    )
  } catch (err) {
    process.stderr.write(
      `agentproto reach test: ${describeDaemonError(err instanceof Error ? err.message : String(err))}\n`,
    )
    return 1
  }
  process.stdout.write(`Test card sent. Press a button on the card in ${started.kind}.\n`)
  const expires = Date.parse(started.expiresAt)
  const deadline = Math.min(
    Date.now() + timeoutMs,
    Number.isFinite(expires) ? expires + 5000 : Date.now() + timeoutMs,
  )
  try {
    const final = await waitForProgress(report.found.url, report.found.token, started.id, () => deadline, () => {})
    if ("error" in final) {
      printProgressFailure(final, "test")
      return 1
    }
    if (final.status === "failed") {
      printProgressFailure(final, "test")
      return 1
    }
    if (values.json) {
      process.stdout.write(`${JSON.stringify(final, null, 2)}\n`)
      return 0
    }
    const answer = final.test?.answer ?? final.test?.state ?? "answered"
    process.stdout.write(`Test card answered: ${answer}\n`)
    return 0
  } catch (err) {
    process.stderr.write(
      `agentproto reach test: ${describeDaemonError(err instanceof Error ? err.message : String(err))}\n`,
    )
    return 1
  }
}
