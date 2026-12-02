/**
 * AIP-53 relocation — the in-process "this app is being relocated" flag the
 * availability guard reads.
 *
 * The flag lives on `globalThis` under a `Symbol.for` key for the same reason
 * app-data-location.ts's temp-root list does: the CLI resolves this package's
 * built dist, where tsup bundles a copy of each module into every entry that
 * imports it (`splitting: false`), so a module-level binding would hand each
 * copy its own set and the relocation module would never reach the guard in
 * app-data.ts. A Symbol.for key is process-wide.
 *
 * The on-disk per-app lock (app-data-relocate.ts) is the cross-process
 * refusal the spec requires; this flag is the in-process half that makes the
 * guard refuse every write while the copy runs, without doing any I/O on the
 * hot path.
 */

const RELOCATING_SLOT = Symbol.for("agentproto.appDataRelocating")
const relocatingSlot = globalThis as Record<symbol, Set<string> | undefined>

function set(): Set<string> {
  let s = relocatingSlot[RELOCATING_SLOT]
  if (s === undefined) {
    s = new Set<string>()
    relocatingSlot[RELOCATING_SLOT] = s
  }
  return s
}

/** Mark `appId` as being relocated (write-refusing until cleared). */
export function markAppRelocating(appId: string): void {
  set().add(appId)
}

/** Clear the flag — the operation finished, succeeded or failed. */
export function clearAppRelocating(appId: string): void {
  set().delete(appId)
}

/** Whether `appId` is currently being relocated. */
export function isAppRelocating(appId: string): boolean {
  return set().has(appId)
}

/** Test seam: forget every flag. */
export function resetAppRelocating(): void {
  set().clear()
}
