/**
 * A tool name written with dots (`app.items.list`) in an allow or deny list, matched at mount time to the one
 * exposed tool it stands for (`app_items_list`). The match reuses the rules that name exposed tools, it adds none:
 * `exposedToolName` (`@agentproto/app`) spells the name, `exposedNamesOf` (`apps/reachable-names.ts`, which uses
 * `normalizeToolId`) finds an entry by its id.
 *
 *  - allow: exactly one match admits that exposed tool; zero or several admit no exposed tool, with a warning naming the entry.
 *  - deny: every match is refused (refusing more is the safe side), with a warning when there is not exactly one.
 *  - a `*` entry (`app.items.*`) stands for every exposed tool whose name starts with the spelled prefix; it is
 *    expanded to those names, never turned into a prefix that could also cover a daemon tool. Several matches are what a
 *    prefix is for, so only a `*` entry that matches none warns; a deny grant on such an entry follows the same rule
 *    as a deny list ({@link expandDottedGrants}).
 *  - the entry as written is kept too: it names only itself, so it widens nothing, and a tool registered under that exact
 *    name (an imported tool, for instance) or an existing refusal keeps its effect. An entry with no dot, or a
 *    `skill.<name>` opt-in, is left alone and never resolved.
 *  - an allowlist is never widened beyond what its entries name; one that names nothing admits nothing
 *    (see `toolListsAdmit`).
 *  - the deny grants an agent's `deny` entries produce are resolved the same way, at the one place that judges them
 *    (`toolDenyRefusal`), so a refusal holds at the mount, on the app route and at the `app_tool_call` door.
 *
 * Opting in to a `write` / `approve` exposed tool is not done here: it still takes the exact exposed name under
 * `{ kind: mcp, server: agentproto, allow }` (`exposedOptInMatches`), so a dotted name never grants it.
 */

import { exposedToolName, type AppExposedTool } from "@agentproto/app"
import { exposedNamesOf } from "../../apps/reachable-names.js"
import type { Grant } from "@agentproto/policy"
import { SKILL_OPT_IN_PREFIX } from "../../skill-imports.js"
import type { SessionToolRestrictions } from "./types.js"

/** The part of an installed app this module reads. */
export interface ExposingApp {
  readonly exposes?: { readonly prefix?: string; readonly tools?: readonly AppExposedTool[] }
}

/** Where a warning goes; the default prints each distinct line once. */
export type DottedWarn = (line: string) => void

const printed = new Set<string>()
/** Bound on the lines remembered, as `REPORTED_MAX` in `inherit-deny.ts`: past it the memory restarts and a line may print again. */
const PRINTED_MAX = 5000
const printOnce: DottedWarn = line => {
  if (printed.has(line)) return
  if (printed.size >= PRINTED_MAX) printed.clear()
  printed.add(line)
  console.warn(`[tool-names] ${line}`)
}

/** A name to resolve: it has a dot, and is not a `skill.<name>` opt-in (those are skills, not tools). */
const hasDot = (name: string): boolean => name.includes(".") && !name.startsWith(SKILL_OPT_IN_PREFIX)

interface Exposed { readonly name: string; readonly access: string }

function exposedTools(apps: readonly ExposingApp[]): Exposed[] {
  return apps.flatMap(app => {
    const prefix = app.exposes?.prefix
    if (prefix === undefined) return []
    return (app.exposes?.tools ?? []).flatMap(entry => {
      try { return [{ name: exposedToolName(prefix, entry), access: entry.access }] } catch { return [] }
    })
  })
}

/** The exposed names a dotted entry stands for, distinct and sorted. */
export function matchDotted(entry: string, apps: readonly ExposingApp[]): string[] {
  const out = new Set<string>()
  const star = entry.endsWith("*")
  const body = star ? entry.slice(0, -1) : entry
  for (const app of apps) {
    const prefix = app.exposes?.prefix
    if (prefix === undefined) continue
    if (!star) {
      for (const n of exposedNamesOf(app, body)) out.add(n)
      // `<prefix>.<id>` or the bare id: the same spelling rule as the exposed name itself.
      try {
        const spelled = exposedToolName(prefix, { id: body })
        if ((app.exposes?.tools ?? []).some(t => safeName(prefix, t) === spelled)) out.add(spelled)
      } catch { /* not a spelling of any name */ }
    } else {
      // The prefix is spelled by the same rule: a trailing character stands in for the rest of the name.
      let spelled: string
      try { spelled = exposedToolName(prefix, { id: `${body}x` }).slice(0, -1) } catch { continue }
      for (const t of exposedTools([app])) if (t.name.startsWith(spelled)) out.add(t.name)
    }
  }
  return [...out].sort()
}

function safeName(prefix: string, entry: AppExposedTool): string | undefined {
  try { return exposedToolName(prefix, entry) } catch { return undefined }
}

/**
 * `names` with every dotted entry replaced by what it resolves to. `undefined` stays `undefined` (no list); an
 * allowlist never grows beyond the exposed tools its dotted entries match.
 */
export function resolveDottedNames(
  names: ReadonlySet<string> | undefined,
  apps: () => readonly ExposingApp[],
  role: "allow" | "deny",
  warn: DottedWarn = printOnce,
): ReadonlySet<string> | undefined {
  if (names === undefined) return undefined
  if (![...names].some(hasDot)) return names
  const known = apps()
  const out = new Set<string>()
  for (const entry of names) {
    out.add(entry)
    if (!hasDot(entry)) continue
    const found = matchDotted(entry, known)
    const star = entry.endsWith("*")
    if (role === "allow") {
      if (found.length === 0) warn(`"${entry}" in an allow list matches no exposed tool: it admits nothing but a tool of that exact name.`)
      else if (found.length > 1 && !star) warn(`"${entry}" in an allow list matches several exposed tools (${found.join(", ")}): none of them is admitted. Use the exact name.`)
      else for (const n of found) out.add(n)
    } else {
      if (found.length === 0) warn(`"${entry}" in a deny list matches no exposed tool: it refuses nothing.`)
      else if (found.length > 1 && !star) warn(`"${entry}" in a deny list matches several exposed tools (${found.join(", ")}): all of them are refused.`)
      for (const n of found) out.add(n)
    }
  }
  return out
}

/** A recorded restriction with its dotted entries resolved; the same object when it has none. */
export function resolveDottedRecord(
  record: SessionToolRestrictions,
  apps: () => readonly ExposingApp[],
  warn?: DottedWarn,
): SessionToolRestrictions {
  const dotted = (list: readonly string[] | undefined): boolean => list?.some(hasDot) ?? false
  if (!dotted(record.allowTools) && !dotted(record.denyTools)) return record
  const allow = record.allowTools ? resolveDottedNames(new Set(record.allowTools), apps, "allow", warn) : undefined
  const deny = record.denyTools ? resolveDottedNames(new Set(record.denyTools), apps, "deny", warn) : undefined
  return { ...record, ...(allow ? { allowTools: [...allow] } : {}), ...(deny ? { denyTools: [...deny] } : {}) }
}

/**
 * Says why a dotted entry in an agent's `exposedToolOptIn` opts nothing in: the opt-in is by exact exposed name, so a
 * `write` / `approve` tool it matches stays closed until that exact name is listed.
 */
export function warnDottedOptIn(optIn: readonly string[] | undefined, apps: () => readonly ExposingApp[], warn: DottedWarn = printOnce): void {
  const dotted = (optIn ?? []).filter(hasDot)
  if (dotted.length === 0) return
  const known = apps()
  const access = new Map(exposedTools(known).map(t => [t.name, t.access]))
  for (const entry of dotted) {
    const found = matchDotted(entry, known).filter(n => access.get(n) !== "read")
    if (found.length === 1) warn(`"${entry}" in an opt-in does not open "${found[0]}": opting in to a write tool takes its exact name (${found[0]}).`)
    else warn(`"${entry}" in an opt-in opens no exposed tool: an opt-in takes exact exposed names.`)
  }
}

/** The `agentproto/<name>` scope of a deny grant, with `<name>` when it is one to resolve. */
const dottedScopeName = (scope: unknown): string | undefined =>
  typeof scope === "string" && scope.startsWith("agentproto/") && hasDot(scope.slice("agentproto/".length)) ? scope.slice("agentproto/".length) : undefined

/**
 * `grants` plus, for each deny on `agentproto/<dotted name>`, the same deny on every exposed tool the name stands for. The
 * original grant stays. Grants with no such scope come back as they are (the same array).
 */
export function expandDottedGrants(grants: readonly Grant[], apps: () => readonly ExposingApp[], warn: DottedWarn = printOnce): readonly Grant[] {
  const isDottedDeny = (g: Grant): boolean => g.effect === "deny" && (g.actions ?? []).some(a => dottedScopeName((a as { scope?: unknown }).scope) !== undefined)
  if (!grants.some(isDottedDeny)) return grants
  const known = apps()
  const extra: Grant[] = []
  for (const g of grants) {
    if (!isDottedDeny(g)) continue
    for (const action of g.actions ?? []) {
      const name = dottedScopeName((action as { scope?: unknown }).scope)
      if (name === undefined) continue
      const found = matchDotted(name, known)
      // The rule of a deny list: none warns, several warn unless the entry is a `*` prefix. Every match is refused either way.
      if (found.length === 0) warn(`"${name}" in a deny matches no exposed tool: it refuses nothing but a tool of that exact name.`)
      else if (found.length > 1 && !name.endsWith("*")) warn(`"${name}" in a deny matches several exposed tools (${found.join(", ")}): all of them are refused.`)
      for (const n of found) extra.push({ ...g, actions: [{ ...action, scope: `agentproto/${n}` }] } as Grant)
    }
  }
  return [...grants, ...extra]
}
