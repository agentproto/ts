/**
 * Re-reads agent cards when one changes. After each routine reconcile the
 * daemon watches the folders of the cards it just read, plus `.agents/` when it
 * exists. A change schedules ONE reconcile after a debounce delay; a folder
 * that does not exist yet is caught by the periodic pass, which stays.
 *
 * Watching is not recursive (recursive watching depends on the platform), so an
 * edit to a routine file that lives outside its card's folder, or the creation
 * of `.agents/` itself, waits for the periodic pass. The
 * the watch function and the clock are injectable so tests use doubles.
 */

import { watch as fsWatch, existsSync } from "node:fs"
import { dirname, join } from "node:path"

/** Same delay as the `session_role_watch` debounce. */
export const CARD_WATCH_DEBOUNCE_MS = 400

export interface CardWatchHandle {
  close(): void
}

/** `onError` is called when the watcher fails after it started. */
export type CardWatchFn = (path: string, onChange: () => void, onError: (err: unknown) => void) => CardWatchHandle

export interface CardWatchClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const defaultWatch: CardWatchFn = (path, onChange, onError) => {
  const watcher = fsWatch(path, { persistent: false }, () => onChange())
  watcher.on("error", onError)
  return { close: () => watcher.close() }
}

const defaultClock: CardWatchClock = {
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    timer.unref?.()
    return timer
  },
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
}

const listeners = new Set<() => void>()

/** Subscribes to `create_agent` writes; returns the unsubscribe. */
export function onAgentCreated(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Called by `create_agent` after it wrote a card. A listener that throws never fails the tool. */
export function notifyAgentCreated(): void {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      /* the periodic pass catches up */
    }
  }
}

export interface CardWatcher {
  /** Replaces the watched set with `.agents/` (when it exists) plus the folders of `cardPaths` (AGENT.md files). */
  sync(cardPaths: Iterable<string>): void
  /** Schedules a reconcile after the debounce, as a change would. */
  trigger(): void
  close(): void
}

export function createCardWatcher(opts: {
  workspace: string
  reconcile: () => Promise<unknown>
  watch?: CardWatchFn
  clock?: CardWatchClock
  debounceMs?: number
  exists?: (path: string) => boolean
  warn?: (message: string) => void
}): CardWatcher {
  const watch = opts.watch ?? defaultWatch
  const clock = opts.clock ?? defaultClock
  const delay = opts.debounceMs ?? CARD_WATCH_DEBOUNCE_MS
  const exists = opts.exists ?? existsSync
  const warn = opts.warn ?? ((m: string) => console.warn(m))
  const handles = new Map<string, CardWatchHandle>()
  let timer: unknown
  let closed = false

  const drop = (dir: string): void => {
    const handle = handles.get(dir)
    handles.delete(dir)
    try {
      handle?.close()
    } catch {
      /* already closed */
    }
  }

  const trigger = (): void => {
    if (closed) return
    if (timer !== undefined) clock.clearTimeout(timer)
    timer = clock.setTimeout(() => {
      timer = undefined
      if (closed) return
      void opts.reconcile().catch(err => warn(`[card-watch] reconcile failed: ${err instanceof Error ? err.message : String(err)}`))
    }, delay)
  }

  return {
    trigger,
    sync(cardPaths) {
      if (closed) return
      const wanted = new Set<string>()
      const agentsDir = join(opts.workspace, ".agents")
      if (exists(agentsDir)) wanted.add(agentsDir)
      for (const path of cardPaths) wanted.add(dirname(path))
      for (const dir of [...handles.keys()]) if (!wanted.has(dir)) drop(dir)
      for (const dir of wanted) {
        if (handles.has(dir) || !exists(dir)) continue
        try {
          handles.set(
            dir,
            watch(dir, trigger, err => {
              warn(`[card-watch] watcher on ${dir} failed: ${err instanceof Error ? err.message : String(err)}`)
              drop(dir)
            }),
          )
        } catch (err) {
          warn(`[card-watch] cannot watch ${dir}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    },
    close() {
      closed = true
      if (timer !== undefined) clock.clearTimeout(timer)
      timer = undefined
      for (const dir of [...handles.keys()]) drop(dir)
    },
  }
}
