/**
 * The programmatic `label` move behind the label hand-over (#3648).
 *
 * A spawn that supersedes a live same-label holder takes the label over, and
 * the demoted row must stop carrying it — otherwise it stays the first live
 * match for every later spawn and keeps being reported as the superseded one.
 *
 * Deliberately NOT `renameSession`: that is the human write-path, which sets
 * `renamedByUser: true` and announces `session:renamed`. This move is
 * daemon-internal and silent, like `inheritDisplayName`'s restart carry-over.
 */

import type { SessionDescriptor } from "./contract.js"

/**
 * Clear `desc.label` in place. Returns whether anything changed.
 *
 * The caller is responsible for the persistence side effects (the row write
 * and the index sidecar) — `registry.clearSpawnLabel` does both.
 */
export function clearSpawnLabel(desc: Pick<SessionDescriptor, "label">): boolean {
  if (desc.label === undefined) return false
  delete desc.label
  return true
}
