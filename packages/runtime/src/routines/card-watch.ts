/**
 * Re-reads agent cards when one changes. After each routine reconcile the
 * daemon watches the folders of the cards it just read, plus `.agents/` when it
 * exists. A change schedules ONE reconcile after a debounce delay; a folder
 * that does not exist yet is caught by the periodic pass, which stays.
 *
 * Only what can change a card's routines wakes the watcher: `AGENT.md` in a
 * card folder, the top-level entries of `.agents/`, and the resolved routine
 * files of the cards (watched through their parent folder, by file name). Other
 * writes in a card folder (notes, logs) are ignored. A burst is debounced, with
 * a cap: the reconcile runs at most `maxWaitMs` after the first event of the
 * burst, so a steady writer cannot starve it.
 *
 * Watching is not recursive (recursive watching depends on the platform), so
 * the creation of `.agents/` itself waits for the periodic pass. The watch
 * function and the clock are injectable so tests use doubles.
 */

import { watch as fsWatch, existsSync } from "node:fs"
import { basename, dirname, join } from "node:path"

/** Same delay as the `session_role_watch` debounce. */
export const CARD_WATCH_DEBOUNCE_MS = 400
/** A reconcile runs at most this long after the first event of a burst. */
export const CARD_WATCH_MAX_WAIT_MS = 2_000

export interface CardWatchHandle {
  close(): void
}

/** `onError` is called when the watcher fails after it started. */
export type CardWatchFn = (path: string, onChange: (filename?: string | null) => void, onError: (err: unknown) => void) => CardWatchHandle

export interface CardWatchClock {
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const defaultWatch: CardWatchFn = (path, onChange, onError) => {
  const watcher = fsWatch(path, { persistent: false }, (_event, filename) => onChange(filename === null ? null : filename?.toString()))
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

const listeners = new Map<string, Set<() => void>>()

/** Subscribes to `create_agent` writes in one workspace; returns the unsubscribe. */
export function onAgentCreated(workspace: string, listener: () => void): () => void {
  let set = listeners.get(workspace)
  if (!set) listeners.set(workspace, (set = new Set()))
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0 && listeners.get(workspace) === set) listeners.delete(workspace)
  }
}

/** Called by `create_agent` after it wrote a card. A listener that throws never fails the tool. */
export function notifyAgentCreated(workspace: string): void {
  for (const listener of [...(listeners.get(workspace) ?? [])]) {
    try {
      listener()
    } catch {
      /* the periodic pass catches up */
    }
  }
}

export interface CardWatcher {
  /**
   * Replaces the watched set with `.agents/` (when it exists), the folders of `cardPaths`
   * (AGENT.md files) and the parent folders of `routineFiles` (resolved routine files).
   */
  sync(cardPaths: Iterable<string>, routineFiles?: Iterable<string>): void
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
  maxWaitMs?: number
  exists?: (path: string) => boolean
  warn?: (message: string) => void
}): CardWatcher {
  const watch = opts.watch ?? defaultWatch
  const clock = opts.clock ?? defaultClock
  const delay = opts.debounceMs ?? CARD_WATCH_DEBOUNCE_MS
  const maxWait = opts.maxWaitMs ?? CARD_WATCH_MAX_WAIT_MS
  const exists = opts.exists ?? existsSync
  const warn = opts.warn ?? ((m: string) => console.warn(m))
  const handles = new Map<string, CardWatchHandle>()
  /** Per watched folder: the file names that matter, or `null` for every name. */
  const accepts = new Map<string, Set<string> | null>()
  let timer: unknown
  let capTimer: unknown
  let closed = false

  const drop = (dir: string): void => {
    const handle = handles.get(dir)
    handles.delete(dir)
    accepts.delete(dir)
    try {
      handle?.close()
    } catch {
      /* already closed */
    }
  }

  const clearTimers = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer)
    if (capTimer !== undefined) clock.clearTimeout(capTimer)
    timer = undefined
    capTimer = undefined
  }

  // Each burst gets a token: whichever of its two timers fires first ends the burst,
  // and the other one is a no-op even if the clock still runs it after `clearTimeout`.
  let burst = 0

  const fire = (token: number): void => {
    if (token !== burst) return
    burst++
    clearTimers()
    if (closed) return
    void opts.reconcile().catch(err => warn(`[card-watch] reconcile failed: ${err instanceof Error ? err.message : String(err)}`))
  }

  const trigger = (): void => {
    if (closed) return
    const token = burst
    if (timer !== undefined) clock.clearTimeout(timer)
    timer = clock.setTimeout(() => fire(token), delay)
    if (capTimer === undefined) capTimer = clock.setTimeout(() => fire(token), maxWait)
  }

  return {
    trigger,
    sync(cardPaths, routineFiles = []) {
      if (closed) return
      const wanted = new Map<string, Set<string> | null>()
      const agentsDir = join(opts.workspace, ".agents")
      if (exists(agentsDir)) wanted.set(agentsDir, null)
      const names = (dir: string): Set<string> => {
        let set = wanted.get(dir)
        if (!set) wanted.set(dir, (set = new Set()))
        return set
      }
      // A folder already marked accept-all (`null`, i.e. `.agents/`) stays so.
      const add = (dir: string, name: string): void => {
        if (wanted.has(dir) && wanted.get(dir) === null) return
        names(dir).add(name)
      }
      for (const path of cardPaths) add(dirname(path), "AGENT.md")
      for (const file of routineFiles) add(dirname(file), basename(file))
      for (const dir of [...handles.keys()]) if (!wanted.has(dir)) drop(dir)
      for (const [dir, accept] of wanted) {
        accepts.set(dir, accept)
        if (handles.has(dir) || !exists(dir)) continue
        try {
          handles.set(
            dir,
            watch(
              dir,
              filename => {
                const only = accepts.get(dir)
                // An unknown file name (some platforms omit it) is treated as a match.
                if (only && typeof filename === "string" && !only.has(filename)) return
                trigger()
              },
              err => {
                warn(`[card-watch] watcher on ${dir} failed: ${err instanceof Error ? err.message : String(err)}`)
                drop(dir)
              },
            ),
          )
        } catch (err) {
          warn(`[card-watch] cannot watch ${dir}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    },
    close() {
      closed = true
      burst++
      clearTimers()
      for (const dir of [...handles.keys()]) drop(dir)
    },
  }
}
