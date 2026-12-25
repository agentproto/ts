import type { SessionDescriptor } from "./descriptor.js"
import { getSlug } from "./contract.js"
import { mintSlug, SessionSlugTakenError } from "./ref.js"

/**
 * What an explicit slug write (`renameSession`) would do, decided before
 * anything is written, as an `apply` to run on the renamed session once the
 * rest of the patch is valid (an empty slug clears it; dead holders give their
 * handle up). Throws when a live session holds the
 * handle, or when `raw` has no letter or digit. The handle is never bent into
 * `-2`: an explicit rename takes the slugified form or is refused.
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
  const reclaim: SessionDescriptor[] = []
  for (const other of rows) {
    if (other.id === selfId || getSlug(other) !== slug) continue
    if (other.status === "running" || other.status === "starting") {
      throw new SessionSlugTakenError(slug, other.id)
    }
    reclaim.push(other)
  }
  return {
    // Dead holders give the handle up, then the session takes it.
    apply: target => {
      for (const held of reclaim) {
        held.slug = undefined
        held.name = undefined
      }
      target.slug = slug
    },
  }
}
