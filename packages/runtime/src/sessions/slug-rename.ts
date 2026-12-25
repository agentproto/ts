import type { SessionDescriptor } from "./descriptor.js"
import { getSlug } from "./contract.js"
import { mintSlug, SessionSlugTakenError } from "./ref.js"

/**
 * What an explicit slug write (`renameSession`) would do, decided before
 * anything is written, as an `apply` to run on the renamed session once the
 * rest of the patch is valid (an empty slug clears it). Throws when ANY other
 * session holds the handle, live or stopped (a stopped session stays
 * readable, and sometimes relaunchable, by its name, so it keeps it), or when
 * `raw` has no letter or digit. The handle is never bent into `-2`: an
 * explicit rename takes the slugified form or is refused.
 */
export function planSlugRename(
  selfId: string,
  raw: string | null,
  rows: Iterable<SessionDescriptor>,
): { apply: (target: SessionDescriptor) => void } {
  const wanted = raw === null ? "" : raw.trim()
  if (wanted === "") return { apply: target => void (target.slug = undefined) }
  if (!/[a-z0-9]/i.test(wanted)) {
    throw new Error(`renameSession: slug "${wanted}" has no letter or digit`)
  }
  const slug = mintSlug(wanted, () => false, selfId)
  for (const other of rows) {
    if (other.id !== selfId && getSlug(other) === slug) throw new SessionSlugTakenError(slug, other.id, other.status)
  }
  return { apply: target => void (target.slug = slug) }
}

/**
 * A spawn that asks for a handle takes it from a STOPPED holder (clearing that
 * row's `slug` and legacy `name`), so `stop X && terminal --slug X` round-trips.
 * Live holders keep theirs: the caller's `mintSlug` then appends `-2`, `-3`, ….
 * This is the creation rule only; a rename never takes a handle (see
 * {@link planSlugRename}).
 */
export function reclaimDeadSlug(rows: Iterable<SessionDescriptor>, wanted: string, id: string): void {
  const base = mintSlug(wanted, () => false, id)
  for (const d of rows) {
    if (getSlug(d) !== base || d.status === "running" || d.status === "starting") continue
    d.slug = undefined
    d.name = undefined
  }
}

/** The HTTP answer for a failed `renameSession`: 409 `slug_taken` (with the
 *  holder and its state) when the slug is held, 400 for a slug with no letter
 *  or digit, 404 for an unknown session, else 500. */
export function renameFailure(err: unknown): { status: number; body: Record<string, unknown> } {
  const message = err instanceof Error ? err.message : String(err)
  if (err instanceof SessionSlugTakenError) {
    return { status: 409, body: { error: "slug_taken", message, slug: err.slug, heldBy: err.heldBy, heldStatus: err.heldStatus } }
  }
  if (message.includes("has no letter or digit")) return { status: 400, body: { error: "invalid_slug", message } }
  return { status: message.includes("no session") ? 404 : 500, body: { error: "rename_failed", message } }
}
