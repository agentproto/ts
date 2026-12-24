/** How `routine_list` shows a routine: the compact projection of a definition with its owner, source and real state. */

import { z } from "zod"
import type { RoutineListEntry } from "../automation/routine-registrar.js"

export const ROUTINE_LIST_DESCRIPTION =
  "List all AIP-41 routine DEFINITIONS known from `.routines/*`, installed apps and agent cards (id, " +
  "owner, source, schedule, enabled). `enabled` is the real state: an app or agent routine is off until a " +
  "person turns it on (`routine_set_enabled`); an agent routine whose schedule or target changed in its card " +
  "is off again and carries `consentRevoked`. See `workflow_list` / `activities_list` " +
  "for run history. COMPACT BY DEFAULT: each entry is a slim projection " +
  "(id/description/version/schedule/enabled/owner/source/consentRevoked/tags); pass `full: true` " +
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
  ...(r.consentRevoked !== undefined ? { consentRevoked: r.consentRevoked } : {}),
  tags: r.tags,
})

export const ROUTINE_TRIGGER_DESCRIPTION =
  "Fire an AIP-41 routine's target immediately, bypassing its schedule — for testing/debugging a " +
  "`.routines/<id>/ROUTINE.md` manifest without waiting for its cron schedule. Works even when the " +
  "routine is `enabled: false` or hasn't been registered as a live cron job yet. An agent card's " +
  "routine (`agent:<cardKey>/<id>`) is the exception: it runs only once a person switched it on " +
  "(`routine_set_enabled`) for its current schedule and target, otherwise it is refused."

export const ROUTINE_SET_ENABLED_DESCRIPTION =
  "Turn an installed app's routine, or an agent card's routine, on or off. `ref` is the id " +
  "listed by `routine_list`: `<appId>/<id>` or the FULL `agent:<cardKey>/<id>` name (taken whole, " +
  "never split, so an id with `/` works). App and agent routines are registered disabled; " +
  "enabling one schedules its cron job, disabling removes it. An app routine's choice is kept " +
  "with the installed app. An agent routine's consent is kept by the daemon and bound to its " +
  "schedule and target: if the card changes either, the routine goes back off (see " +
  "`consentRevoked` in `routine_list`) and must be switched on again; a changed description " +
  "does not matter, and a card that disappears and comes back unchanged is on again. The cron " +
  "job carries the owning agent as its creator. Switching off also works for a routine whose card " +
  "is unreadable or gone (its cron job is removed, its consent cleared). Unknown fields are refused. " +
  "For an app routine, changing a schedule recreates the cron job (history reset, pause lost); " +
  "for an agent routine, a changed schedule or target revokes consent and removes the cron job."

export const routineSetEnabledSchema = z
  .object({
    ref: z.string().min(1).describe("The routine's id as listed: `<appId>/<id>` or `agent:<cardKey>/<id>`."),
    enabled: z.boolean().describe("true to schedule it, false to remove its job."),
  })
  .strict()
