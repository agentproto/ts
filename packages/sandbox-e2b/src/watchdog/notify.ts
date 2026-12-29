import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import type { Notice, Notifier } from "./types.js"

/** Runs a configurable shell command per notice; the text is on stdin and in WATCH_MESSAGE.
 *  Nothing here knows which channel the command talks to. Non-zero exit or timeout = not delivered. */
export function commandNotifier(command: string, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Notifier {
  return {
    send(n: Notice): Promise<void> {
      return new Promise((resolve, reject) => {
        const child = spawn("sh", ["-c", command], {
          env: {
            ...(opts.env ?? process.env),
            WATCH_KIND: n.kind,
            WATCH_SANDBOX: n.sandboxId,
            WATCH_AT: new Date(n.at).toISOString(),
            WATCH_MESSAGE: n.message,
          },
          stdio: ["pipe", "ignore", "pipe"],
        })
        let err = ""
        child.stderr.on("data", d => (err = (err + String(d)).slice(-300)))
        const timer = setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs ?? 30_000)
        child.on("error", e => (clearTimeout(timer), reject(e)))
        child.on("close", code => {
          clearTimeout(timer)
          if (code === 0) resolve()
          else reject(new Error(`notify command exited ${code}${err ? `: ${err.trim()}` : ""}`))
        })
        child.stdin.on("error", () => {})
        child.stdin.end(n.message)
      })
    },
  }
}

/** Appends one JSON line per notice (tests, audit trail). */
export function fileNotifier(path: string): Notifier {
  return {
    async send(n: Notice): Promise<void> {
      appendFileSync(path, JSON.stringify({ kind: n.kind, at: new Date(n.at).toISOString(), sandboxId: n.sandboxId, message: n.message }) + "\n")
    },
  }
}

/** Every notifier must accept the notice for it to count as delivered. */
export function allNotifiers(list: Notifier[]): Notifier {
  return {
    async send(n) {
      for (const x of list) await x.send(n)
    },
  }
}
