/**
 * The one ROUTINE.md renderer. `routineVerbs.create|update` produce their file
 * through `renderRoutineMd`, so a routine renders to the same bytes whichever
 * path wrote it, and the body is normalised the same way `renderAgentMd` /
 * `renderRoleMd` normalise theirs.
 */

import { canonicalFrontmatter, stringifyManifest } from "@agentproto/doctype"
import type { RoutineHandle } from "./types.js"

/** A routine handle paired with its ROUTINE.md body. */
export interface RoutineEntry {
  readonly routine: RoutineHandle
  readonly body?: string | undefined
}

/**
 * Serialise a routine entry to ROUTINE.md text: `routine/v1` frontmatter, then
 * the trimmed body. Trimming keeps a render of a file read back from disk
 * byte-identical, so an update does not grow blank lines.
 */
export function renderRoutineMd(entry: RoutineEntry): string {
  return stringifyManifest({
    data: canonicalFrontmatter(entry.routine, {
      schema: "routine/v1",
    }),
    body: entry.body,
  })
}
