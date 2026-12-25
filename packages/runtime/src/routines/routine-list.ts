/** How `routine_list` shows a routine: the compact projection of a definition with its owner, source and real state. */

import { z } from "zod"
import type { RoutineListEntry } from "../automation/routine-registrar.js"

export const ROUTINE_LIST_DESCRIPTION =
  "List all AIP-41 routine DEFINITIONS known from `.routines/*`, installed apps and agent cards (id, " +
  "owner, source, schedule, enabled). `enabled` is the real state: an app or agent routine is off until a " +
  "person turns it on (`routine_set_enabled`); an agent or app routine whose schedule, target, identity or resolved workflow file (content or symlink) changed " +
  "is off again and carries `consentRevoked`, and `enabled: false` in its file pauses it (consent kept, `pausedByFile: true`). See `workflow_list` / `activities_list` " +
  "for run history. COMPACT BY DEFAULT: each entry is a slim projection " +
  "(id/description/version/schedule/enabled/owner/source/consentRevoked/pausedByFile/tags; for an agent routine also its `target`, for an agent or app routine its `v2:` `fingerprint`); pass `full: true` " +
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
  ...(r.source === "agent" ? { target: r.target } : {}),
  ...(r.fingerprint !== undefined ? { fingerprint: r.fingerprint } : {}),
  ...(r.consentRevoked !== undefined ? { consentRevoked: r.consentRevoked } : {}),
  ...(r.pausedByFile ? { pausedByFile: true } : {}),
  tags: r.tags,
})

export const ROUTINE_TRIGGER_DESCRIPTION =
  "Fire an AIP-41 routine's target immediately, bypassing its schedule — for testing/debugging a " +
  "`.routines/<id>/ROUTINE.md` manifest without waiting for its cron schedule. Works even when the " +
  "routine is `enabled: false` or hasn't been registered as a live cron job yet. An agent card's " +
  "routine (`agent:<cardKey>/<id>`) and an app's routine (`<appId>/<id>`) are the exception: they run only once a person switched them on " +
  "(`routine_set_enabled`) for their current schedule, target, identity and resolved workflow file, otherwise they are refused."

export const ROUTINE_SET_ENABLED_DESCRIPTION =
  "Turn an installed app's routine, or an agent card's routine, on or off. `ref` is the id " +
  "listed by `routine_list`: `<appId>/<id>` or the FULL `agent:<cardKey>/<id>` name (taken whole, " +
  "never split, so an id with `/` works). App and agent routines are registered disabled; " +
  "enabling one schedules its cron job, disabling removes it. An app routine's choice is kept " +
  "with the installed app. An agent routine's consent is kept by the daemon and bound to its " +
  "schedule, target and trigger identity AND, for a workflow target, to the content of the workflow file it runs " +
  "(a link swapped to another file counts): if any changes, the routine goes back off (see " +
  "`consentRevoked` in `routine_list`) and must be switched on again; a changed description " +
  "does not matter, and a card that disappears and comes back unchanged is on again. For an agent " +
  "target, consent covers the target as written, not the files of another agent's card. Pass the " +
  "`fingerprint` you saw in `routine_list` (with the target) to switch on exactly what you reviewed: " +
  "a mismatch is refused, and so is a `v1:` fingerprint read before the `v2:` format. An app routine switched on is " +
  "bound the same way: an app update that changes it switches it back off. `enabled: false` in a routine's file " +
  "pauses it without erasing the consent. This tool is a reserved act (`host_exec_and_auth`): an operator that closed " +
  "it refuses a caller without operator proof, as for `cron_create`. The cron " +
  "job carries the owning agent as its creator. Switching off also works for a routine whose card " +
  "is unreadable or gone (its cron job is removed, its consent cleared). Unknown fields are refused. " +
  "For an agent or app routine, a change of schedule, target, identity or workflow file revokes consent and removes the cron job."

export const routineSetEnabledSchema = z
  .object({
    ref: z.string().min(1).describe("The routine's id as listed: `<appId>/<id>` or `agent:<cardKey>/<id>`."),
    enabled: z.boolean().describe("true to schedule it, false to remove its job."),
    fingerprint: z.string().min(1).optional().describe("The `fingerprint` shown by `routine_list` (agent or app routine); switching on is refused if it is no longer the current one, or is a stale `v1:` one."),
  })
  .strict()
