/**
 * Why an app service died, for the daemon log: the exit code or signal, and
 * the last lines the process wrote to stderr. The text is bounded and masked:
 * a service inherits the daemon's environment and often prints its
 * configuration when it crashes.
 */

import type { ChildProcess } from "node:child_process"
import { APP_ID_ENV, SESSION_ID_ENV } from "../sessions/contract.js"
import { maskSecrets } from "../approvals/mask-secrets.js"
import { isSecretEnvName, makeRedactor, secretishLiteralValues } from "../sandbox/exec-env-profiles.js"

/** Raw stderr kept in memory per process. */
const TAIL_BYTES = 16 * 1024
/** What reaches the daemon log for one exit. */
const MAX_LINES = 20
const MAX_LINE_CHARS = 300
/** `exit` can fire before the last stderr chunk is read, and a descendant that
 *  inherited the pipe can hold it open for good, hence a bounded wait. */
const DRAIN_MS = 250

const ANSI_ESCAPE = /\x1b\[[0-?]*[ -/]*[@-~]/g
const CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi
/** A private key whose first lines fell out of the kept tail. */
const CUT_PRIVATE_KEY = /^(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z ]*PRIVATE KEY-----/
/** The same, when its last line was never printed: a leading base64 block. */
const CUT_KEY_BODY = /^(?:[A-Za-z0-9+/=]{40,}(?:\n|$))+(?:[A-Za-z0-9+/=]+(?:\n|$))?/

/**
 * The environment values to hide: the `sandbox_exec` policy (a secret-like
 * name, or any long value), except what a crash report needs to stay readable
 * and that is no secret: absolute paths (`PWD`, `HOME`, found in every stack
 * trace) and the ids the daemon sets. Each line of a multi-line value counts,
 * since the start of the value may be cut off.
 */
function secretValues(env: Record<string, string>): string[] {
  const candidates = Object.entries(env).filter(
    ([name, value]) => isSecretEnvName(name) || !(value.startsWith("/") || name === APP_ID_ENV || name === SESSION_ID_ENV),
  )
  return secretishLiteralValues(Object.fromEntries(candidates)).flatMap(value =>
    value.includes("\n") ? [value, ...value.split(/\r?\n/)] : [value],
  )
}

export type ServiceExit =
  | { code: number | null; signal: NodeJS.Signals | null }
  | { error: Error }

/** `code 1`, `signal SIGKILL`, or the reason the process never started. */
export function describeServiceExit(exit: ServiceExit): string {
  if ("error" in exit) return `spawn error: ${maskSecrets(exit.error.message)}`
  if (exit.signal !== null) return `signal ${exit.signal}`
  return `code ${exit.code ?? "unknown"}`
}

/** The bounded, masked last lines of a raw stderr text. `cut` says that the
 *  start of the text is missing. */
export function stderrTailLines(raw: string, env: Record<string, string>, cut = false): string[] {
  let text = raw
  if (cut) {
    // The first line is partial: half a secret matches no pattern.
    const newline = text.indexOf("\n")
    text = newline === -1 ? "" : text.slice(newline + 1)
  }
  text = text.replace(ANSI_ESCAPE, "").replace(/\r\n?/g, "\n")
  if (cut) text = text.replace(CUT_PRIVATE_KEY, "[redacted]").replace(CUT_KEY_BODY, "[redacted]\n")
  // Masked as a whole, before any cut into lines, so no secret is split first.
  text = maskSecrets(makeRedactor(secretValues(env))(text).replace(URL_CREDENTIALS, "$1[redacted]@"))
  return text
    .replace(CONTROL_CHARS, "")
    .split("\n")
    .map(line => line.trimEnd())
    .filter(line => line.length > 0)
    .slice(-MAX_LINES)
    .map(line => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}...` : line))
}

/**
 * Follow a child's stderr from its spawn. The returned function writes one
 * report through `log` once stderr is drained (at once when it is not piped).
 */
export function trackServiceStderr(
  child: ChildProcess,
  env: Record<string, string>,
): (headline: string, log: (message: string) => void) => void {
  const stderr = child.stderr
  if (!stderr) return (headline, log) => log(`${headline}; stderr not captured`)
  let tail: Buffer = Buffer.alloc(0)
  let cut = false
  const onData = (chunk: Buffer | string): void => {
    const all = Buffer.concat([tail, Buffer.from(chunk)])
    cut ||= all.length > TAIL_BYTES
    tail = all.subarray(-TAIL_BYTES)
  }
  stderr.on("data", onData)
  return (headline, log) => {
    let written = false
    const write = (): void => {
      if (written) return
      written = true
      clearTimeout(timer)
      // A descendant can keep writing to this pipe long after the exit.
      stderr.off("data", onData).off("end", write).off("close", write)
      const lines = stderrTailLines(tail.toString("utf8"), env, cut)
      log(
        lines.length === 0
          ? `${headline}; ${cut ? "last stderr line too long to show" : "nothing on stderr"}`
          : `${headline}; last stderr lines:\n${lines.map(line => `  | ${line}`).join("\n")}`,
      )
    }
    const timer = setTimeout(write, DRAIN_MS)
    if (stderr.closed || stderr.readableEnded) write()
    else stderr.once("end", write).once("close", write)
  }
}
