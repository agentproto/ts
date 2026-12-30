/**
 * The temporary roots the data location control refuses, and the test seam that
 * replaces them. A module of its own, importing nothing of the daemon: the test
 * setup loads it before any suite has mocked `node:os`.
 */

import { tmpdir } from "node:os"

/** The platform's temporary trees, compared after realpath like the checked
 *  path: macOS resolves `/tmp` to `/private/tmp` and `os.tmpdir()` to
 *  `/private/var/folders/...`, so the list carries both spellings. */
const defaultTempRoots = (): readonly string[] => ["/tmp", "/private/tmp", "/var/folders", tmpdir()]

// The temp-roots state lives on `globalThis` under a `Symbol.for` key, not
// in a module binding, for the same reason first-party-modules.ts keeps its
// registry there: the CLI resolves this package's built dist, where tsup
// bundles a copy of this module into every entry that imports it
// (`splitting: false`), so a module-level binding would hand each copy its
// own state and {@link setDataLocationTempRoots} would only reach one of
// them. A Symbol.for key is process-wide.
const TEMP_ROOTS_SLOT = Symbol.for("agentproto.appDataLocationTempRoots")
const tempRootsSlot = globalThis as Record<symbol, readonly string[] | undefined>

export function currentTempRoots(): readonly string[] {
  return tempRootsSlot[TEMP_ROOTS_SLOT] ?? defaultTempRoots()
}

/** Test seam: replace the temporary roots the control refuses (a hermetic
 *  test fixture lives under `os.tmpdir()`, exactly what the default list
 *  refuses — so a test suite points the control at its own scratch tree
 *  instead, and a refusal test at the roots it wants refused). `undefined`
 *  restores the platform defaults. Only tests call this. */
export function setDataLocationTempRoots(roots: readonly string[] | undefined): void {
  tempRootsSlot[TEMP_ROOTS_SLOT] = roots === undefined ? undefined : [...roots]
}
