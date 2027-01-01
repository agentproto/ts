/**
 * In-box command execution and binary-safe file transfer on top of the Gaara
 * API. `exec` is capped at 30s by the service, so longer commands run through
 * `/commands` and are polled; the files API only carries UTF-8 text, so bytes
 * travel as base64.
 */

import { randomUUID } from "node:crypto"
import { GaaraApiError, type GaaraClient } from "./api.js"

/** The service's ceiling for the short `exec` route. */
const SHORT_EXEC_MAX_SECONDS = 30
const MAX_COMMAND_SECONDS = 86_400
export const DEFAULT_COMMAND_TIMEOUT_MS = 600_000
/** The command array may hold 30,000 bytes of JSON; longer scripts go through a file. */
const MAX_ARGV_JSON_BYTES = 28_000
/** Client-side margin past the in-box limit before a command is abandoned. */
const OVERDUE_GRACE_MS = 60_000
/** Bytes per `readFile` slice: its base64 stays under the 1 MiB exec output cap. */
const READ_CHUNK_BYTES = 700 * 1024
const READ_CHUNK_B64_CHARS = Math.ceil(READ_CHUNK_BYTES / 3) * 4
/** Base64 characters per upload part: under the 8 MiB file API cap, multiple of 4. */
const WRITE_CHUNK_B64_CHARS = 8_000_000

export interface GaaraCommandResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
  truncated: boolean
}

export interface GaaraCommandOpts {
  timeoutMs?: number
  cwd?: string
  env?: Record<string, string>
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Run a shell script in the box. A non-zero exit is a result, not a throw. */
export async function runCommand(
  client: GaaraClient,
  boxId: string,
  script: string,
  opts: GaaraCommandOpts = {},
): Promise<GaaraCommandResult> {
  const seconds = Math.min(
    MAX_COMMAND_SECONDS,
    Math.max(1, Math.ceil((opts.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS) / 1000)),
  )
  let body = opts.cwd === undefined ? script : `cd ${shellQuote(opts.cwd)} || exit 1\n${script}`
  if (Buffer.byteLength(JSON.stringify(["sh", "-c", body])) > MAX_ARGV_JSON_BYTES) {
    const file = `/tmp/agentproto-cmd-${randomUUID()}.sh`
    await client.writeTextFile(boxId, file, body)
    body = `sh ${file}; rc=$?; rm -f ${file}; exit $rc`
  }
  const command = ["sh", "-c", body]
  const env = opts.env !== undefined && Object.keys(opts.env).length > 0 ? { env: opts.env } : {}

  if (seconds <= SHORT_EXEC_MAX_SECONDS) {
    const result = await client.exec(boxId, { command, timeout: seconds, ...env })
    const timedOut = result.timed_out === true
    return {
      exitCode: timedOut ? 124 : result.exit_code,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut,
      truncated: result.truncated === true,
    }
  }

  const commandId = randomUUID()
  await client.startCommand(boxId, { command_id: commandId, command, timeout: seconds, ...env })
  const deadline = Date.now() + seconds * 1000 + OVERDUE_GRACE_MS
  const stdout: Buffer[] = []
  const stderr: Buffer[] = []
  const positions = { stdout: 0, stderr: 0 }
  let truncated = false
  for (;;) {
    const part = await client.readCommand(boxId, commandId, positions)
    stdout.push(Buffer.from(part.stdout, "base64"))
    stderr.push(Buffer.from(part.stderr, "base64"))
    positions.stdout = part.next_stdout
    positions.stderr = part.next_stderr
    truncated ||= (part.skipped ?? 0) > 0
    if (part.state === "finished") {
      const timedOut = part.timed_out === true || part.end_reason === "time_limit"
      if (!timedOut && part.end_reason !== undefined && part.end_reason !== "exited") {
        throw new GaaraApiError(`gaara: command ended without exiting (${part.end_reason})`, {
          status: null,
          code: part.end_reason,
        })
      }
      return {
        exitCode: timedOut ? 124 : (part.exit_code ?? -1),
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        truncated,
      }
    }
    if (Date.now() >= deadline) {
      await client.stopCommand(boxId, commandId).catch(() => undefined)
      throw new GaaraApiError(`gaara: command still running ${OVERDUE_GRACE_MS}ms past its ${seconds}s limit`, {
        status: null,
        code: "command_overdue",
      })
    }
    // A paused box answers at once; do not spin on it.
    if (part.stdout === "" && part.stderr === "") await client.sleep(1000)
  }
}

export async function readBoxFile(client: GaaraClient, boxId: string, path: string): Promise<Uint8Array> {
  const chunks: Buffer[] = []
  for (let index = 0; ; index++) {
    const result = await runCommand(
      client,
      boxId,
      // No pipe: it would report base64's status, and a failed `dd` would read
      // back as an empty file. The slice goes through a private temp file.
      `test -f ${shellQuote(path)} && test -r ${shellQuote(path)} && slice=$(mktemp) || exit 1\n` +
        `dd if=${shellQuote(path)} of="$slice" ibs=${READ_CHUNK_BYTES} skip=${index} count=1 2>/dev/null && ` +
        `base64 -w0 "$slice"; rc=$?; rm -f "$slice"; exit $rc`,
      { timeoutMs: SHORT_EXEC_MAX_SECONDS * 1000 },
    )
    if (result.exitCode !== 0) {
      throw new Error(`gaara readFile: cannot read "${path}" (exit ${result.exitCode})`)
    }
    if (result.truncated) throw new Error(`gaara readFile: output of "${path}" was cut by the service`)
    const encoded = result.stdout.trim()
    if (encoded.length > 0) chunks.push(Buffer.from(encoded, "base64"))
    if (encoded.length < READ_CHUNK_B64_CHARS) break
  }
  return new Uint8Array(Buffer.concat(chunks))
}

export async function writeBoxFile(
  client: GaaraClient,
  boxId: string,
  path: string,
  data: Uint8Array,
): Promise<void> {
  const encoded = Buffer.from(data).toString("base64")
  const part = `/tmp/agentproto-upload-${randomUUID()}`
  const directory = path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || "/"
  const parts: string[] = []
  for (let offset = 0; offset === 0 || offset < encoded.length; offset += WRITE_CHUNK_B64_CHARS) {
    const file = `${part}.${parts.length}`
    await client.writeTextFile(boxId, file, encoded.slice(offset, offset + WRITE_CHUNK_B64_CHARS))
    parts.push(file)
  }
  const result = await runCommand(
    client,
    boxId,
    `mkdir -p ${shellQuote(directory)} && cat ${parts.join(" ")} | base64 -d > ${shellQuote(path)}; ` +
      `rc=$?; rm -f ${parts.join(" ")}; exit $rc`,
    { timeoutMs: 120_000 },
  )
  if (result.exitCode !== 0) {
    throw new Error(`gaara writeFile: cannot write "${path}" (exit ${result.exitCode}: ${result.stderr.trim()})`)
  }
}
