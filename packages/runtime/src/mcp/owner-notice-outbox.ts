/**
 * Messages for the owner that must arrive: written to disk first, sent, and
 * removed only once the send worked. A failed send is tried again later, and
 * what is left over is sent when the daemon starts again.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

const FIRST_RETRY_MS = 30_000
const MAX_RETRY_MS = 10 * 60_000

export interface OwnerNoticeOutbox {
  /** Keeps the message and tries to send it. Never rejects. */
  post(message: string): Promise<void>
  /** Stops the retries; what is not sent stays on disk. */
  stop(): void
}

export function createOwnerNoticeOutbox(opts: {
  file: string
  send: (message: string) => Promise<void>
  retryMs?: number
}): OwnerNoticeOutbox {
  const first = opts.retryMs ?? FIRST_RETRY_MS
  let delay = first
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  let chain: Promise<void> = Promise.resolve()

  const read = (): string[] => {
    try {
      const value: unknown = JSON.parse(readFileSync(opts.file, "utf8"))
      return Array.isArray(value) ? value.filter((m): m is string => typeof m === "string") : []
    } catch {
      return []
    }
  }
  const write = (messages: string[]): void => {
    mkdirSync(dirname(opts.file), { recursive: true })
    writeFileSync(`${opts.file}.tmp`, JSON.stringify(messages), { mode: 0o600 })
    renameSync(`${opts.file}.tmp`, opts.file)
  }
  /** Kept here too, so a disk that refuses the write does not lose the message while the daemon runs. */
  const pending = read()
  const save = (): void => {
    try {
      write(pending)
    } catch {
      console.warn("[owner-notice] a message for the owner could not be saved to disk")
    }
  }

  const flush = async (): Promise<void> => {
    clearTimeout(timer)
    while (!stopped && pending.length > 0) {
      try {
        await opts.send(pending[0]!)
      } catch {
        console.warn("[owner-notice] a message for the owner could not be sent; it is kept and will be sent later")
        if (stopped) return
        timer = setTimeout(() => void run(), delay)
        timer.unref?.()
        delay = Math.min(delay * 2, MAX_RETRY_MS)
        return
      }
      delay = first
      pending.shift()
      save()
    }
  }
  const run = (): Promise<void> => (chain = chain.then(flush))

  if (pending.length > 0) void run()

  return {
    post(message) {
      pending.push(message)
      save()
      return run()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
