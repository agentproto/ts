import type { InstalledApp } from "./registry.js"

/**
 * What a person chose for each app routine survives a reinstall, for the
 * routines the new manifest still declares. Returns the record field to spread
 * (empty when nothing is kept).
 */
export function keptRoutineState(
  previous: InstalledApp["routineState"],
  routines: readonly { id: string }[] | undefined,
): Pick<InstalledApp, "routineState"> | Record<string, never> {
  const keep = Object.fromEntries(Object.entries(previous ?? {}).filter(([id]) => routines?.some(r => r.id === id)))
  return Object.keys(keep).length > 0 ? { routineState: keep } : {}
}
