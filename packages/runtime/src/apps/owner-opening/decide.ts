/**
 * AIP-53 screen-access rules for an owner opening. The registry owner's
 * page-tool rules use `page-decision.ts`.
 *
 * Input: what the host knows about the app (`OwnerAppFacts`, read from the registry and the app's TOOL.md cards by `ownerAppFacts`), the tool id
 * and its arguments. Output: open, with who runs it, or closed, with a fixed reason. The reason is for the audit line and the tests; the caller
 * of the route only ever sees the stable code `host_only`, with nothing that names another app.
 *
 * Order, each step able to close:
 *   1. an envelope tool (`app_tool_call`) is unwrapped, to a bounded depth, and the inner tool is what is judged;
 *   2. the closed set (`closed-set.ts`) wins over everything, `ui.remote.open` included;
 *   3. the tool is in THIS app's `ui.tools` (the tools a page gets for free are judged like any other: they have no exemption here);
 *   4. the app has not closed it (`ui.remote.close` wins over `ui.remote.open`);
 *   5. who runs it is resolved: an imported tool is closed unless the owner agreed to that exact `imported:<alias>/<tool>` in the daemon's configuration and the alias is bound to this app, a tool the app bundles (a TOOL.md) runs as the app's own, anything else is a host tool;
 *   6. the class is decided AFTER that: a host tool is open only if the host's own read list says so and rule 8 does not close it (a few reads, only for certain arguments), an app tool only by its card (the stricter of
 *      `exposes` and TOOL.md wins), or because `ui.remote.open` lists it and its card allows a small write.
 */

import { isSameApp } from "@agentproto/apps"

import { READ_ONLY_NATIVE_TOOLS } from "../../permissions/default-action-declarations.js"
import { closedHostReason, hostReadArgs, hostReadArgsProblem, OPEN_HOST_READS, OWNER_DATA_PLANE_TOOLS } from "./closed-set.js"

/** The parts of a TOOL.md the decision reads. */
export interface OwnerToolCard {
  readonly riskLevel: number
  readonly costClass: string
  readonly approval: string
  readonly mutates: readonly string[]
  readonly tags: readonly string[]
}

export interface OwnerAppFacts {
  readonly appId: string
  /** The app's `ui.tools`. */
  readonly uiTools: readonly string[]
  /** `ui.pageTools`: tools only the app's own page may call. */
  readonly pageTools: readonly string[]
  /** `exposes.tools`, id to access class. */
  readonly exposes: ReadonlyMap<string, "read" | "write" | "approve">
  /** The TOOL.md cards the app bundles, by tool id. */
  readonly cards: ReadonlyMap<string, OwnerToolCard>
  /** False when the cards could not be read: nothing can then be told apart from a host tool of the same name, so every tool is closed. */
  readonly cardsReadable: boolean
  /** `ui.remote.open` and `ui.remote.close`. */
  readonly remoteOpen: readonly string[]
  readonly remoteClose: readonly string[]
  /**
   * The owner's agreement for this app's imported tools (`apps.ownerOpening.importedOpen`), read live by the host, plus the app the import of that
   * alias is bound to in the host's imports file (`undefined` when it is unbound, unknown or ambiguous). Absent = every imported tool is closed.
   * The app's manifest has no say here: it can only remove (`remoteClose`).
   */
  readonly imported?: { readonly alias: string; readonly tools: readonly string[]; readonly aliasBoundTo: string | undefined }
}

export type OwnerClosedReason =
  | "envelope_malformed"
  | "envelope_too_deep"
  | "envelope_other_app"
  | "closed_set"
  | "not_in_ui_tools"
  | "closed_by_app"
  | "imported"
  | "page_only"
  | "no_card"
  | "host_tool_not_open"
  | "not_a_read"
  | "other_app_data"
  | "host_read_args"

export type OwnerDecision =
  | { readonly open: true; readonly runner: "host" | "app" | "imported"; /** The tool that runs, after any envelope. */ readonly tool: string; readonly args: Record<string, unknown> }
  | { readonly open: false; readonly reason: OwnerClosedReason }

/** How many envelopes are looked through. Deeper is closed. */
export const MAX_ENVELOPE_DEPTH = 3
const ENVELOPE_TOOL = "app_tool_call"

const HOST_READS: ReadonlySet<string> = new Set(READ_ONLY_NATIVE_TOOLS)
const OPEN_HOSTS: ReadonlySet<string> = new Set(OPEN_HOST_READS)
const DATA_PLANE: ReadonlySet<string> = new Set(OWNER_DATA_PLANE_TOOLS)

const closed = (reason: OwnerClosedReason): OwnerDecision => ({ open: false, reason })

/** The exact id `imported:<alias>/<tool>` the owner agreed to, for an app whose import of that alias is bound to it. Names are compared whole: no prefix, no pattern, no case folding. */
function importedAgreed(facts: OwnerAppFacts, tool: string): boolean {
  const g = facts.imported
  if (g === undefined || g.aliasBoundTo === undefined || !isSameApp(g.aliasBoundTo, facts.appId)) return false
  return g.tools.some(name => tool === `imported:${g.alias}/${name}`)
}

/** No approval: `auto`, or `on-mutate` on a tool that mutates nothing (which never asks). */
const asksNoApproval = (card: OwnerToolCard): boolean => card.approval === "auto" || (card.approval === "on-mutate" && card.mutates.length === 0)

/** The card says this tool is a read: risk 0, trivial cost, no approval, mutates nothing and carries no write tag. */
export function cardSaysRead(card: OwnerToolCard): boolean {
  return card.riskLevel === 0 && card.costClass === "trivial" && asksNoApproval(card) && card.mutates.length === 0 && !card.tags.some(t => t === "mutator" || t === "write")
}

/** The card allows a small write to be opened by `ui.remote.open`: no approval at all, trivial cost, risk 1 at most. */
export function cardAllowsOpenWrite(card: OwnerToolCard): boolean {
  return card.approval === "auto" && card.costClass === "trivial" && card.riskLevel <= 1
}

/** Why `ui.remote.open` may not list this tool of this app, or undefined when the host accepts it. The host's check, made at install and on every call. */
export function remoteOpenProblem(facts: Pick<OwnerAppFacts, "uiTools" | "cards" | "exposes" | "cardsReadable"> & { readonly remoteClose?: readonly string[] }, tool: string): string | undefined {
  if (facts.remoteClose?.includes(tool)) return "it is also in `ui.remote.close`, which wins"
  if (closedHostReason(tool) !== undefined) return "it is in the host's closed set"
  if (!facts.uiTools.includes(tool)) return "it is not in `ui.tools`"
  if (tool.startsWith("imported:")) return "it is an imported tool, which the host cannot check"
  const card = facts.cards.get(tool)
  if (!facts.cardsReadable || card === undefined) return "it has no readable TOOL.md to check"
  if (facts.exposes.get(tool) === "approve") return "it is exposed with an approval"
  if (!cardAllowsOpenWrite(card)) return "its TOOL.md declares an approval, a cost class other than trivial or a risk level above 1"
  return undefined
}

/** Is a TOOL.md-backed app tool open to the owner, as a read or as a write the app opens. Stricter wins where `exposes` and the card disagree. */
function appToolOpen(facts: OwnerAppFacts, tool: string, card: OwnerToolCard): boolean {
  const access = facts.exposes.get(tool)
  if (access === "approve") return false
  if (facts.remoteOpen.includes(tool)) return remoteOpenProblem(facts, tool) === undefined
  if (access === "write") return false
  return cardSaysRead(card)
}

/** Forces the route's app id on a data-plane tool. An args value naming another app is refused, never rewritten. */
function forceDataPlane(facts: OwnerAppFacts, tool: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!DATA_PLANE.has(tool)) return args
  const named = args.appId
  if (named !== undefined && (typeof named !== "string" || !isSameApp(named, facts.appId))) return undefined
  return { ...args, appId: facts.appId }
}

/** Looks through the envelope tool, to `MAX_ENVELOPE_DEPTH`. The inner call must address this very app. */
export function unwrapOwnerTool(facts: Pick<OwnerAppFacts, "appId">, tool: string, args: Record<string, unknown>, maxDepth = MAX_ENVELOPE_DEPTH): { tool: string; args: Record<string, unknown> } | Extract<OwnerDecision, { open: false }> {
  let t = tool
  let a = args
  for (let depth = 0; t === ENVELOPE_TOOL; depth++) {
    if (depth >= maxDepth) return { open: false, reason: "envelope_too_deep" }
    if (typeof a.tool !== "string" || a.tool === "") return { open: false, reason: "envelope_malformed" }
    if (a.appId !== undefined && (typeof a.appId !== "string" || !isSameApp(a.appId, facts.appId))) return { open: false, reason: "envelope_other_app" }
    const inner = a.args
    if (inner !== undefined && (inner === null || typeof inner !== "object" || Array.isArray(inner))) return { open: false, reason: "envelope_malformed" }
    t = a.tool
    a = (inner as Record<string, unknown> | undefined) ?? {}
  }
  return { tool: t, args: a }
}

export function decideOwnerTool(facts: OwnerAppFacts, toolIn: string, argsIn: Record<string, unknown>): OwnerDecision {
  const unwrapped = unwrapOwnerTool(facts, toolIn, argsIn)
  if ("open" in unwrapped) return unwrapped
  const { tool, args } = unwrapped
  if (closedHostReason(tool) !== undefined) return closed("closed_set")
  if (!facts.cardsReadable) return closed("no_card")
  if (!facts.uiTools.includes(tool)) return closed("not_in_ui_tools")
  if (facts.remoteClose.includes(tool)) return closed("closed_by_app")
  if (tool.startsWith("imported:")) {
    if (facts.pageTools.includes(tool)) return closed("page_only")
    return importedAgreed(facts, tool) ? { open: true, runner: "imported", tool, args } : closed("imported")
  }
  if (facts.pageTools.includes(tool)) return closed("page_only")
  const card = facts.cards.get(tool)
  if (card !== undefined) {
    // Who runs it is the app: its own TOOL.md wins over a host tool of the same name.
    return appToolOpen(facts, tool, card) ? { open: true, runner: "app", tool, args } : closed("not_a_read")
  }
  if (!HOST_READS.has(tool) || !OPEN_HOSTS.has(tool)) return closed(HOST_READS.has(tool) ? "host_tool_not_open" : "no_card")
  if (hostReadArgsProblem(tool, args) !== undefined) return closed("host_read_args")
  const forced = forceDataPlane(facts, tool, hostReadArgs(tool, args))
  return forced === undefined ? closed("other_app_data") : { open: true, runner: "host", tool, args: forced }
}

/**
 * The same decision for a tool of ANOTHER app reached through `ui.crossApp` (rule 10): only a read, judged on the target's own facts. The target
 * needs no entry in its `ui.tools`, and `ui.remote.open` of the target plays no part (a write is never opened across apps).
 */
export function decideOwnerCrossAppTool(target: OwnerAppFacts, tool: string, args: Record<string, unknown>): OwnerDecision {
  if (closedHostReason(tool) !== undefined) return closed("closed_set")
  if (!target.cardsReadable) return closed("no_card")
  if (target.remoteClose.includes(tool)) return closed("closed_by_app")
  if (tool.startsWith("imported:")) return closed("imported")
  if (target.pageTools.includes(tool)) return closed("page_only")
  const card = target.cards.get(tool)
  if (card === undefined) return closed("no_card")
  if (target.exposes.get(tool) !== "read" || !cardSaysRead(card)) return closed("not_a_read")
  return { open: true, runner: "app", tool, args }
}
