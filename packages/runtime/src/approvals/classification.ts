/**
 * Type, origin and state of an approval request, computed by the daemon.
 *
 * Pure functions, no I/O. A model never chooses a category or a source: the
 * model-callable tool refuses both, and `POST /approvals` only gives a
 * `declaredCategory` that is checked here.
 *
 * Category, from the most trustworthy step to the least; the first that yields
 * a value wins:
 *   1. the declaration of the target (a requestable target);
 *   2. what the daemon itself knows (a bridge it runs, a pairing, a tool it created);
 *   3. the table in the manifest of the installed app, for its own requests;
 *   4. a value sent over HTTP, counted only where the manifest of the app it
 *      names has an entry for this very kind or target that says the same (step 3
 *      has then taken it, unverified for a network caller); a category the
 *      manifest uses for another tool is only recorded in `categoryDeclared`;
 *   5. the space of the target (`harness:`, `app:` and imported tools give
 *      `tool`, `workflow:` gives `workflow`);
 *   6. the table of legacy `kind` values, then `other` (`categoryVerified: false`).
 * When two steps disagree the earlier one wins and the discarded value is kept
 * in `categoryDeclared`.
 */

import { parseTargetId, targetOfKind, TARGET_SPACES, type TargetSpace } from "../permissions/target-id.js"
import type { ApprovalRecord, ResponderStepRecord } from "./types.js"

export const APPROVAL_CATEGORIES = [
  "tool",
  "outbound",
  "money",
  "secret",
  "browser",
  "code",
  "install",
  "authority",
  "data",
  "workflow",
  "review",
  "other",
] as const
export type ApprovalCategory = (typeof APPROVAL_CATEGORIES)[number]

export const isApprovalCategory = (v: unknown): v is ApprovalCategory =>
  typeof v === "string" && (APPROVAL_CATEGORIES as readonly string[]).includes(v)

export const APPROVAL_SOURCE_TYPES = ["app", "imported", "harness", "workflow", "host", "operator"] as const
export type ApprovalSourceType = (typeof APPROVAL_SOURCE_TYPES)[number]
export const isApprovalSourceType = (v: unknown): v is ApprovalSourceType =>
  typeof v === "string" && (APPROVAL_SOURCE_TYPES as readonly string[]).includes(v)

/** Where a request comes from. `verified` is true only when the daemon derived it itself. */
export interface ApprovalSource {
  type: ApprovalSourceType
  id: string
  verified: boolean
}

/** Who can actually stop the action. */
export const APPROVAL_CONTROLS = ["host", "harness", "service", "workflow", "none", "unknown"] as const
export type ApprovalControl = (typeof APPROVAL_CONTROLS)[number]

/** Why the request exists. */
export const APPROVAL_REASONS = [
  "agent-rule",
  "shared-rule",
  "declared-default",
  "no-rule",
  "exception",
  "agent-request",
  "service-request",
  "unknown",
] as const
export type ApprovalReason = (typeof APPROVAL_REASONS)[number]

/** What the daemon itself knows about a request it opens. Only daemon code builds it. */
export interface ApprovalHostFacts {
  /** The site vouches for the target, the kind and the appId it passes: it took them from its own
   *  knowledge, never from a caller. Each internal site says so itself; `facts` alone proves nothing. */
  attested?: true
  /** Step 2: a category the daemon knows (a bridge it runs, a pairing, a tool it created). */
  category?: ApprovalCategory
  source?: ApprovalSource
  control?: ApprovalControl
  reason?: ApprovalReason
  /** The call would have gone through with a notice that could not be written. Said on the card only: the record's `reason` vocabulary has no word for it. */
  noticeUnwritable?: true
  /** Set only by the rule resolver, when a rule applied: `<layer>:<pattern>`. */
  policyRuleId?: string
  /** True when an agent opened the request on its own. */
  voluntary?: boolean
  /** The ordered responders the resolved rule names. Absent: the request opens as it always did. */
  responders?: ResponderStepRecord[]
  /** The rule played on another command than the one written: the one a part really runs. Shown on the card; never part of what an approval binds. */
  reading?: { text: string; doubtful: boolean; via: string }
}

/** What an installed app's manifest says about its own requests. */
export interface AppManifestCategories {
  /** Category by target id or by `kind`. */
  categories?: Readonly<Record<string, ApprovalCategory>>
  /** Kinds or targets of the app's requests that are a control point of the app itself. */
  controls?: readonly string[]
}

/** Step 1: declared on a requestable target. */
export const TARGET_DECLARED_CATEGORY: Readonly<Record<string, ApprovalCategory>> = {
  "action:pull-request:merge": "code",
  // A site goes on the internet, and stopping one withdraws it: both are outward acts.
  "action:site:publish": "outbound",
  "action:site:stop": "outbound",
}

/** Step 6: the legacy `kind` values the daemon and its known producers wrote. */
const LEGACY_KIND_CATEGORY: Readonly<Record<string, ApprovalCategory>> = {
  send: "outbound",
  publish: "outbound",
  "outbound.send": "outbound",
  message_send: "outbound",
  spend: "money",
  "forge.budget_set": "money",
  "forge.key_create": "secret",
  "bureau.recipe-write": "browser",
  "bureau.protected-login": "browser",
  "action:pull-request:merge": "code",
  "action:site:publish": "outbound",
  "action:site:stop": "outbound",
  created_tool_call: "install",
  sudo_winget_package: "install",
  device_pairing: "authority",
  "prod-change": "data",
  "infra-access": "data",
  config: "data",
  decision: "review",
  arbitrage: "review",
}

export interface ClassifyInput {
  kind: string
  /** The target and `appId` below are attested by the daemon (an internal site opened the
   *  request). False for a network caller: its target and `appId` are claims, so the steps
   *  that read them (1, 3, 5) give a value that is not verified. */
  attested: boolean
  target?: string
  appId?: string
  hostCategory?: ApprovalCategory
  /** Step 4 input: the value a network caller sent. It never sets the category by itself: it is kept
   *  in `categoryDeclared` unless the manifest entry of this kind or target says the same. */
  declaredCategory?: ApprovalCategory
  /** Step 3 input: the manifest of the app that opened the request, when installed. */
  manifest?: AppManifestCategories
}

export interface Classification {
  category: ApprovalCategory
  categoryVerified: boolean
  /** The value a more trusted step overrode (or a declared one that was not accepted). */
  categoryDeclared?: ApprovalCategory
}

/** A value of a table by its own key: a key from a caller such as `constructor` is never found on the prototype. */
const own = <T>(t: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined =>
  t !== undefined && key !== undefined && Object.hasOwn(t, key) ? t[key] : undefined

export function classifyApproval(input: ClassifyInput): Classification {
  const target = input.target ?? targetOfKind(input.kind)
  const done = (category: ApprovalCategory, categoryVerified: boolean): Classification => ({
    category,
    categoryVerified,
    ...(input.declaredCategory !== undefined && input.declaredCategory !== category
      ? { categoryDeclared: input.declaredCategory }
      : {}),
  })

  // 1. the declaration of the target
  const declared = own(TARGET_DECLARED_CATEGORY, target)
  if (declared) return done(declared, input.attested)
  // 2. what the daemon knows
  if (input.hostCategory) return done(input.hostCategory, true)
  // 3. the manifest table of the app that opened the request
  const table = input.manifest?.categories
  const fromManifest = own(table, target) ?? own(table, input.kind)
  // A stored table is re-checked: an unknown value falls through like any other unknown category.
  if (isApprovalCategory(fromManifest)) return done(fromManifest, input.attested)
  // 4. a declared value counts only where the manifest has an entry for this very kind or target and that
  //    entry says the same: step 3 has taken it. A value the manifest uses for another tool is only recorded.
  // 5. the space of the target
  const space = target === undefined ? undefined : parseTargetId(target)?.space
  const bySpace = space === undefined || !Object.hasOwn(TARGET_SPACES, space) ? undefined : TARGET_SPACES[space]!.category
  // A category the table holds that this reader does not know falls through to `other`, unverified.
  if (isApprovalCategory(bySpace)) return done(bySpace, input.attested)
  // 6. the legacy kind table, then `other`
  return done(own(LEGACY_KIND_CATEGORY, input.kind) ?? "other", false)
}

/** The target space of a record (its own `target`, else the one its legacy kind names). */
export function targetSpaceOf(record: Pick<ApprovalRecord, "kind" | "target">): TargetSpace | undefined {
  const target = targetOfRecord(record)
  return target === undefined ? undefined : parseTargetId(target)?.space
}

const BUREAU_KIND = /^bureau\./

/** The origin a target's space gives (its type, with the scope as id), or undefined. */
export function sourceOfTarget(target: string | undefined): Pick<ApprovalSource, "type" | "id"> | undefined {
  const parsed = target === undefined ? undefined : parseTargetId(target)
  const type = parsed ? TARGET_SPACES[parsed.space]?.sourceType : undefined
  if (!parsed || !parsed.scope || !isApprovalSourceType(type)) return undefined
  return { type, id: parsed.scope }
}

/**
 * The origin of a record, as a reader sees it. A record written with a
 * `source` keeps it, if this reader knows its type. An older one is derived,
 * never rewritten: a `kind` alone proves nothing, so the origin it names is
 * verified only when a session opened the request (the Bureau bridge and the
 * tool gates write that way) and no `appId` rode on it; otherwise it is shown,
 * unverified. An `appId` alone is an unverified app.
 */
export function sourceOfRecord(
  record: Pick<ApprovalRecord, "kind" | "appId" | "source" | "requestedBy">,
): ApprovalSource | undefined {
  if (record.source) return isApprovalSourceType(record.source.type) ? record.source : undefined
  if (record.appId === undefined) {
    const sessionOpened = "sessionId" in record.requestedBy
    if (BUREAU_KIND.test(record.kind)) return { type: "imported", id: "bureau", verified: sessionOpened }
    // The kinds the daemon writes for a tool name their target: the table gives the origin.
    const bySpace = sourceOfTarget(targetOfKind(record.kind))
    if (bySpace) return { ...bySpace, verified: sessionOpened }
  }
  if (record.appId !== undefined) return { type: "app", id: record.appId, verified: false }
  return undefined
}

/**
 * The origin written on a new request. The daemon's own knowledge wins; an
 * `appId` only named by a caller is an unverified app; a target's space gives
 * an unverified origin (the target is a claim too); an operator acting
 * directly is verified. Nothing else gives one.
 */
export function sourceOfRequest(input: {
  hostSource?: ApprovalSource
  /** An internal site opened the request. Without it, every claim stays unverified. */
  attested: boolean
  appId?: string
  target?: string
  requester: ApprovalRecord["requestedBy"]
}): ApprovalSource | undefined {
  if (input.hostSource) return input.hostSource
  if (input.appId !== undefined) return { type: "app", id: input.appId, verified: false }
  const bySpace = sourceOfTarget(input.target)
  if (bySpace) return { ...bySpace, verified: false }
  // Every local HTTP call arrives as the operator: only the daemon's own call sites speak for it.
  if ("operator" in input.requester) return { type: "operator", id: "operator", verified: input.attested }
  return undefined
}

/** The target a record is about: its own, else the one its legacy kind names. One function, so a
 *  later record about several subjects changes this place only. */
export function targetOfRecord(record: Pick<ApprovalRecord, "kind" | "target">): string | undefined {
  return record.target ?? targetOfKind(record.kind)
}

/** The state shown for a record. Derived from stored facts, never stored. */
export const APPROVAL_STATES = [
  "pending",
  "granted",
  "delivered",
  "resumed",
  "transmitted",
  "not_applied",
  "consumed",
  "denied",
  "expired",
  "cancelled",
  "unknown",
] as const
export type ApprovalState = (typeof APPROVAL_STATES)[number]

export function deriveApprovalState(
  record: Pick<ApprovalRecord, "status" | "consumedAt" | "applied" | "resumption" | "operationId">,
): ApprovalState {
  switch (record.status) {
    case "pending":
    case "denied":
    case "expired":
    case "cancelled":
      return record.status
    case "consumed":
      return record.consumedAt ? "consumed" : "unknown"
    case "approved":
      if (record.consumedAt) return "consumed"
      if (record.applied === "transmitted") return "transmitted"
      if (record.applied === "not_applied") return "not_applied"
      if (record.resumption?.state === "resumed") return "resumed"
      if (record.resumption?.state === "delivered") return "delivered"
      // A host that writes `operationId` follows what comes after the answer: nothing yet reads `granted`.
      // Before the amendment nothing says what followed.
      return record.operationId ? "granted" : "unknown"
    default:
      return "unknown"
  }
}

/** Everything a reader adds to a record, computed on read. */
export interface ApprovalView {
  category: ApprovalCategory
  categoryVerified: boolean
  categoryDeclared?: ApprovalCategory
  source?: ApprovalSource
  target?: string
  control: ApprovalControl
  reason: ApprovalReason
  state: ApprovalState
}

export function approvalViewOf(record: ApprovalRecord): ApprovalView {
  // A category or origin type this reader does not know reads as `other` / no origin, unverified:
  // the record stays visible, never hidden or rejected.
  const knownStored = isApprovalCategory(record.category) ? record.category : undefined
  const derived =
    knownStored === undefined
      ? classifyApproval({
          kind: record.kind,
          attested: false,
          ...(record.target !== undefined ? { target: record.target } : {}),
        })
      : undefined
  const source = sourceOfRecord(record)
  const target = targetOfRecord(record)
  const category = knownStored ?? (record.category === undefined ? derived!.category : "other")
  return {
    category,
    categoryVerified: knownStored === undefined ? record.category === undefined && derived!.categoryVerified : record.categoryVerified === true,
    ...(isApprovalCategory(record.categoryDeclared) ? { categoryDeclared: record.categoryDeclared } : {}),
    ...(source ? { source } : {}),
    ...(target !== undefined ? { target } : {}),
    control: record.control ?? "unknown",
    reason: record.reason ?? "unknown",
    state: deriveApprovalState(record),
  }
}
