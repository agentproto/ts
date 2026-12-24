/** How `routine_list` shows a routine: the compact projection of a definition with its owner, source and real state. */

import type { RoutineListEntry } from "../automation/routine-registrar.js"

export const ROUTINE_LIST_DESCRIPTION =
  "List all AIP-41 routine DEFINITIONS known from `.routines/*`, installed apps and agent cards (id, " +
  "owner, source, schedule, enabled). `enabled` is the real state: an app routine is off until a person " +
  "turns it on, and an agent routine is always off for now. See `workflow_list` / `activities_list` " +
  "for run history. COMPACT BY DEFAULT: each entry is a slim projection " +
  "(id/description/version/schedule/enabled/owner/source/tags); pass `full: true` " +
  "(or `compact: false`) for the complete frontmatter including " +
  "target/retry/on_failure/metadata."

export const projectRoutineCompact = (r: RoutineListEntry) => ({
  id: r.id,
  description: r.description,
  version: r.version,
  schedule: r.schedule,
  enabled: r.enabled,
  ...(r.owner !== undefined ? { owner: r.owner } : {}),
  ...(r.source !== undefined ? { source: r.source } : {}),
  tags: r.tags,
})
