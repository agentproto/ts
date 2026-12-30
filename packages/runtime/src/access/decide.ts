/**
 * The access decision: may this identity use this permission on this resource?
 *
 * It answers allow or deny only. The confirmation card that some permission
 * classes need is a later step: an allow here does NOT mean "confirmed".
 *
 * No matching happens here: each binding is compiled to an AIP-38 grant and
 * `evaluateGrants` decides. A part this version does not evaluate (see
 * `evaluated.ts`) is left out of the grant, which reads it as matching. That is
 * what a deny does; an allow holding such a part grants nothing, and its wide
 * reading is only used to say why.
 *
 * Anything missing, invalid or unexpected is a deny. There is no exception for the machine itself: the machine
 * entry does not go through this function yet, and repairing the registry is its
 * operator's own right, exercised without asking here.
 */

import { evaluateGrants, type Condition, type Grant, type GrantDecision } from "@agentproto/policy"
import { CHANNELS, isPublicPrincipal, unevaluatedParts, type UnevaluatedPart } from "./evaluated.js"
import { PERMISSION_RE, UNDECLARED_PERMISSION, parseBinding, type AccessRegistry, type Binding } from "./format.js"
import { resolveIdentity, type ProvedIdentity } from "./identity.js"
import type { RegistryRead } from "./read.js"
import { canonicalResource } from "./resource-path.js"

export interface AccessRequest {
  /** What `readAccessRegistry()` returned, this time. */
  registry: RegistryRead
  identity: ProvedIdentity
  permission: string
  /** A path built by `encodeResource`. */
  resource: string
  context: { channel?: string; now: Date }
  /** The agent making the request, when one does. Always denied in this version. */
  agent?: string
  /** Denies the host derives from existing settings. An allow here refuses the whole request. */
  extraDenies?: readonly Binding[]
}

export type AccessReason =
  | "allowed"
  | "denied-by-binding"
  /** A deny applies because part of it is not evaluated. */
  | "denied-unevaluated"
  /** An allow would apply, but part of it is not evaluated. */
  | "not-evaluated"
  | "condition-not-met"
  | "no-grant"
  | "person-disabled"
  | "agent-not-evaluated"
  | "registry-missing"
  | "registry-invalid"
  | "invalid-request"
  | "error"

export interface AccessDecisionBody {
  allow: boolean
  reason: AccessReason
  /** The binding that decided, when one did. */
  bindingId?: string
  /** The resource judged, a renamed app under its current id. */
  path: string
}

declare const ACCESS_BRAND: unique symbol

/** Minted by `decide()` only, so that later code can require one as an argument. */
export type AccessDecision = Readonly<AccessDecisionBody> & { readonly [ACCESS_BRAND]: true }

function mint(body: AccessDecisionBody): AccessDecision {
  return Object.freeze(body) as AccessDecision
}

interface Compiled {
  id: string
  deny: boolean
  parts: readonly UnevaluatedPart[]
  grant: Grant
}

function compile(registry: AccessRegistry, binding: Binding): Compiled {
  const parts = unevaluatedParts(binding, registry)
  const deny = binding.effect === "deny"
  const { who } = binding

  let principal = who
  if (deny) {
    if (parts.includes("who") || isPublicPrincipal(who)) principal = "*"
  } else if (!who.startsWith("user://")) {
    principal = "*"
  }

  const on = parts.includes("on") ? undefined : canonicalResource(binding.on)
  const scopes = on === undefined ? [undefined] : [on, `${on}/*`]
  const actions = (binding.permissions ?? ["*"]).flatMap(action =>
    scopes.map(scope => (scope === undefined ? { action } : { action, scope })),
  )

  const conditions: Condition[] = []
  if (binding.until) conditions.push({ kind: "until", at: binding.until })
  // One condition that cannot be read and the whole `when` is left out: such a deny applies always.
  const channel = binding.when?.channel
  if (channel !== undefined && !parts.some(p => p.startsWith("when"))) conditions.push({ kind: "channel", value: channel })

  return {
    id: binding.id,
    deny,
    parts,
    grant: { principal, effect: deny ? "deny" : "allow", actions: actions as Grant["actions"], conditions },
  }
}

/** `undefined` = cannot be told: unsatisfied for an allow, holding for a deny. */
function holds(condition: Condition, context: AccessRequest["context"]): boolean | undefined {
  const { channel, now } = context
  if (condition.kind === "until") return now.getTime() < Date.parse(condition.at as string)
  if (condition.kind !== "channel" || channel === undefined || !CHANNELS.includes(channel)) return undefined
  const value = condition.value as readonly string[] | { not: readonly string[] }
  return "not" in value ? !value.not.includes(channel) : value.includes(channel)
}

function judge(request: AccessRequest, path: string): AccessDecisionBody {
  const no = (reason: AccessReason, bindingId?: string): AccessDecisionBody =>
    bindingId === undefined ? { allow: false, reason, path } : { allow: false, reason, bindingId, path }
  const { registry: read, identity, permission, context } = request
  if (read.state !== "ok") return no(`registry-${read.state}`)
  if (
    canonicalResource(request.resource) === undefined ||
    typeof permission !== "string" ||
    !(permission === UNDECLARED_PERMISSION || PERMISSION_RE.test(permission)) ||
    typeof identity.provider !== "string" || typeof identity.subject !== "string" ||
    Number.isNaN(context.now.getTime())
  ) return no("invalid-request")
  if (request.agent !== undefined || identity.provider === "agent-key") return no("agent-not-evaluated")

  const bindings = [...read.registry.bindings]
  for (const raw of request.extraDenies ?? []) {
    const extra = parseBinding(raw)
    if (extra?.effect !== "deny") return no("invalid-request")
    bindings.push(extra)
  }

  const who = resolveIdentity(read.registry, identity)
  if (who.person?.state === "disabled") return no("person-disabled")

  // A suspended identity gets nothing its person was given, and every deny on the person still applies to it.
  const own = who.person && who.record?.state === "suspended" ? `user://${who.person.id}` : undefined
  const principals = own === undefined ? who.principals : [own, ...who.principals]
  const compiled = bindings
    .map(b => compile(read.registry, b))
    .filter(c => own === undefined || c.deny || c.grant.principal !== own)
    // Fully evaluated bindings first, so that one of them is named when it also decides.
    .sort((a, b) => Math.sign(a.parts.length) - Math.sign(b.parts.length))
  const evaluate = (list: readonly Compiled[]): { verdict: GrantDecision; hit?: Compiled } => {
    const verdict = evaluateGrants(list.map(c => c.grant), {
      principals,
      action: permission,
      scope: path,
      now: context.now,
      evaluateCondition: condition => holds(condition, context),
    })
    return { verdict, hit: verdict.inputIndex === undefined ? undefined : list[verdict.inputIndex] }
  }

  const { verdict, hit } = evaluate(compiled.filter(c => c.deny || c.parts.length === 0))
  if (verdict.decision === "allow") {
    return hit ? { allow: true, reason: "allowed", bindingId: hit.id, path } : no("error")
  }
  if (verdict.reason === "explicit-deny") {
    return hit ? no(hit.parts.length === 0 ? "denied-by-binding" : "denied-unevaluated", hit.id) : no("error")
  }
  const unread = evaluate(compiled.filter(c => !c.deny && c.parts.length > 0))
  if (unread.verdict.decision === "allow") return no("not-evaluated", unread.hit?.id)
  return no(verdict.reason === "condition-failed" ? "condition-not-met" : "no-grant")
}

export function decide(request: AccessRequest): AccessDecision {
  let path = ""
  try {
    path = canonicalResource(request.resource) ?? ""
    return mint(judge(request, path))
  } catch {
    return mint({ allow: false, reason: "error", path })
  }
}

/** Why: the very same function, so that what is explained is what is enforced. */
export const explain = decide
