/**
 * Loop guard for the status page's hand-off to the page it was opened for.
 *
 * Once the tunnel is open the status page does `location.replace(next)` and
 * expects the pairing service worker to answer that navigation. Some embedded
 * webviews (Telegram's in-app browser among them) do not route a navigation
 * through the worker: the edge Worker serves this same status page again, which
 * reaches "open" again and redirects again, so the screen sits on "Connected…
 * Opening the Control Center…" for good. The guard remembers, per tab, that this
 * very hand-off was just tried; a second try inside the window is not made and
 * the page offers the link and the system browser instead. No DOM types: the
 * caller passes the storage, so it runs under node in tests.
 */

export interface GuardStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** A hand-off that lands back here within this window counts as a loop. */
export const REDIRECT_LOOP_WINDOW_MS = 20_000

const key = (id: string): string => `agentproto-pair:handoff:${id}`

/** True when this hand-off was already tried a moment ago (do not redo it).
 *  Otherwise records the attempt and returns false. Storage that throws or is
 *  absent never blocks the hand-off. */
export function handoffLooped(
  storage: GuardStorage | undefined,
  id: string,
  next: string,
  now: number = Date.now(),
): boolean {
  if (!storage) return false
  try {
    const raw = storage.getItem(key(id))
    if (raw) {
      const sep = raw.indexOf("|")
      const at = Number(raw.slice(0, sep))
      if (sep > 0 && raw.slice(sep + 1) === next && now - at >= 0 && now - at < REDIRECT_LOOP_WINDOW_MS) return true
    }
    storage.setItem(key(id), `${now}|${next}`)
  } catch {
    return false
  }
  return false
}
