import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import type { Notice, Notifier } from "./types.js"

/** Runs a configurable shell command per notice; the text is on stdin and in WATCH_MESSAGE.
 *  Nothing here knows which channel the command talks to. Non-zero exit or timeout = not delivered. */
export function commandNotifier(command: string, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Notifier {
  const timeoutMs = opts.timeoutMs ?? 30_000
  const useProcessGroup = process.platform !== "win32"
  return {
    send(n: Notice): Promise<void> {
      return new Promise((resolve, reject) => {
        const child = spawn("sh", ["-c", command], {
          detached: useProcessGroup,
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
        let settled = false
        const timer = setTimeout(() => {
          settled = true
          reject(new Error(`notify command timed out after ${timeoutMs} ms`))
          try {
            if (useProcessGroup && child.pid !== undefined) process.kill(-child.pid, "SIGKILL")
            else child.kill("SIGKILL")
          } catch {
            child.kill("SIGKILL")
          } finally {
            child.stdin.destroy()
            child.stderr.destroy()
          }
        }, timeoutMs)
        const settle = (error?: Error): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (error) reject(error)
          else resolve()
        }
        child.on("error", settle)
        child.on("close", code => {
          settle(code === 0 ? undefined : new Error(`notify command exited ${code}${err ? `: ${err.trim()}` : ""}`))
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
