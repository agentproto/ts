/**
 * Messages for the owner that must arrive: written to disk first, sent, and
 * removed once the send worked or was refused for good. Any other failure is
 * tried again later, and what is left over is sent when the daemon starts again.
 * An entry can also be held: on disk but not sent, until it is released. One
 * still held when the daemon starts again was never released, and is sent.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

const FIRST_RETRY_MS = 30_000
const MAX_RETRY_MS = 10 * 60_000

/** Thrown by `send` when no later attempt can succeed: the entry is dropped. */
export class NoticeRefusedError extends Error {}

export interface OwnerNoticeOutbox {
  /** Keeps the entry and tries to send it. Never rejects. */
  post(entry: object): Promise<void>
  /** Writes the entry without sending it and returns its removal. Throws when it cannot be written. */
  hold(entry: object): () => void
  /** What an earlier run left held. */
  readonly recovered: readonly unknown[]
  /** Stops the retries; what is not sent stays on disk. */
  stop(): void
}

export function createOwnerNoticeOutbox(opts: {
  file: string
  /** Builds the message from the entry and sends it. */
  send: (entry: unknown) => Promise<void>
  retryMs?: number
}): OwnerNoticeOutbox {
  const first = opts.retryMs ?? FIRST_RETRY_MS
  let delay = first
  let timer: NodeJS.Timeout | undefined
  let stopped = false
  let chain: Promise<void> = Promise.resolve()

  const read = (): unknown[] => {
    try {
      const value: unknown = JSON.parse(readFileSync(opts.file, "utf8"))
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  }
  const write = (entries: unknown[]): void => {
    mkdirSync(dirname(opts.file), { recursive: true })
    writeFileSync(`${opts.file}.tmp`, JSON.stringify(entries), { mode: 0o600 })
    renameSync(`${opts.file}.tmp`, opts.file)
  }
  const stored = read()
  const isHeld = (e: unknown): e is { held: unknown } => typeof e === "object" && e !== null && "held" in e
  const recovered = stored.filter(isHeld).map(e => e.held)
  /** Kept here too, so a disk that refuses the write does not lose the message while the daemon runs. */
  const pending = stored.map(e => (isHeld(e) ? e.held : e))
  const held = new Set<{ held: object }>()
  const contents = (): unknown[] => [...pending, ...held]
  const save = (): void => {
    try {
      write(contents())
    } catch {
      console.warn("[owner-notice] a message for the owner could not be saved to disk")
    }
  }

  const flush = async (): Promise<void> => {
    clearTimeout(timer)
    while (!stopped && pending.length > 0) {
      try {
        await opts.send(pending[0])
      } catch (err) {
        if (!(err instanceof NoticeRefusedError)) {
          console.warn("[owner-notice] a message for the owner could not be sent; it is kept and will be sent later")
          if (stopped) return
          timer = setTimeout(() => void run(), delay)
          timer.unref?.()
          delay = Math.min(delay * 2, MAX_RETRY_MS)
          return
        }
        console.warn(`[owner-notice] a message for the owner was dropped: ${err.message}`)
      }
      delay = first
      pending.shift()
      save()
    }
  }
  const run = (): Promise<void> => (chain = chain.then(flush))

  if (recovered.length > 0) save()
  if (pending.length > 0) void run()

  return {
    recovered,
    hold(entry) {
      const record = { held: entry }
      held.add(record)
      try {
        write(contents())
      } catch (err) {
        held.delete(record)
        throw err
      }
      return () => {
        if (held.delete(record)) save()
      }
    },
    post(entry) {
      pending.push(entry)
      save()
      return run()
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    },
  }
}
