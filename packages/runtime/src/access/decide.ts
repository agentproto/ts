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
 * The channel is the identity's provider: one vocabulary, so no caller can name
 * another channel than the one that proved the identity.
 *
 * A renamed app has two ids and both can be installed: a deny on one covers
 * both, an allow covers only the id it names.
 *
 * Anything missing, invalid or unexpected is a deny. There is no exception for the machine itself: the machine
 * entry does not go through this function yet, and repairing the registry is its
 * operator's own right, exercised without asking here. The Telegram door asks
 * separately for entry and for the use of an installed app's page tools.
 */

import { evaluateGrants, type Condition, type Grant, type GrantDecision } from "@agentproto/policy"
import { CHANNELS, isPublicPrincipal, personIds, unevaluatedParts, type UnevaluatedPart } from "./evaluated.js"
import { PERMISSION_RE, UNDECLARED_PERMISSION, parseBinding, type AccessRegistry, type Binding } from "./format.js"
import { resolveIdentity, type ProvedIdentity } from "./identity.js"
import type { RegistryRead } from "./read.js"
import { decodeResource, resourceAliases } from "./resource-path.js"

export interface AccessRequest {
  /** What `readAccessRegistry()` returned, this time. */
  registry: RegistryRead
  identity: ProvedIdentity
  permission: string
  /** A path built by `encodeResource`. */
  resource: string
  context: { now: Date }
  /** The agent making the request, or `null` for the person themself. An agent is always denied in this version. */
  agent: string | null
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
  /** What was judged; empty where the request did not give it. */
  identity: Readonly<ProvedIdentity>
  permission: string
  /** The resource judged, as asked. */
  path: string
}

declare const ACCESS_BRAND: unique symbol

/** Minted by `decide()` only. A later door checks one with `isAllowedDecision`, not by reading `allow`. */
export type AccessDecision = Readonly<AccessDecisionBody> & { readonly [ACCESS_BRAND]: true }

/** The brand is a type only, and a spread copy keeps it: this is what tells a minted object apart. */
const MINTED = new WeakMap<object, number>()

function mint(body: AccessDecisionBody, at: number): AccessDecision {
  Object.freeze(body.identity)
  MINTED.set(Object.freeze(body), at)
  return body as AccessDecision
}

/**
 * The check before running something: `decision` was minted by `decide()` and
 * allows exactly this identity, this permission and this resource. It says
 * nothing of time passed since unless the caller supplies the evaluation time. Decide again for each act.
 */
export function isAllowedDecision(
  decision: unknown,
  act: { identity: ProvedIdentity; permission: string; resource: string; now?: Date },
): decision is AccessDecision {
  if (typeof decision !== "object" || decision === null || !MINTED.has(decision)) return false
  const minted = decision as AccessDecision
  return (
    minted.allow &&
    (act.now === undefined || MINTED.get(minted) === act.now.getTime()) &&
    minted.identity.provider === act.identity.provider &&
    minted.identity.subject === act.identity.subject &&
    minted.permission === act.permission &&
    minted.path === act.resource
  )
}

interface Compiled {
  id: string
  deny: boolean
  parts: readonly UnevaluatedPart[]
  grant: Grant
}

function compile(persons: ReadonlySet<string>, binding: Binding): Compiled {
  const parts = unevaluatedParts(binding, persons)
  const deny = binding.effect === "deny"
  const { who } = binding

  let principal = who
  if (deny) {
    if (parts.includes("who") || isPublicPrincipal(who)) principal = "*"
  } else if (!who.startsWith("user://")) {
    principal = "*"
  }

  const names = parts.includes("on") ? undefined : deny ? resourceAliases(binding.on) : [binding.on]
  const scopes = names === undefined ? [undefined] : names.flatMap(on => [on, `${on}/*`])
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
function holds(condition: Condition, channel: string, now: Date): boolean | undefined {
  if (condition.kind === "until") return now.getTime() < Date.parse(condition.at as string)
  if (condition.kind !== "channel" || !CHANNELS.includes(channel)) return undefined
  const value = condition.value as readonly string[] | { not: readonly string[] }
  return "not" in value ? !value.not.includes(channel) : value.includes(channel)
}

type Judged = Pick<AccessDecisionBody, "identity" | "permission" | "path">

function judge(request: AccessRequest, judged: Judged): AccessDecisionBody {
  const no = (reason: AccessReason, bindingId?: string): AccessDecisionBody =>
    bindingId === undefined ? { allow: false, reason, ...judged } : { allow: false, reason, bindingId, ...judged }
  const { identity, permission, path } = judged
  const { registry: read, context, agent } = request
  if (read.state !== "ok") return no(`registry-${read.state}`)
  if (
    path === "" ||
    !(permission === UNDECLARED_PERMISSION || PERMISSION_RE.test(permission)) ||
    identity.provider === "" || identity.subject === "" ||
    !(agent === null || typeof agent === "string") ||
    Number.isNaN(context.now.getTime())
  ) return no("invalid-request")
  if (agent !== null || identity.provider === "agent-key") return no("agent-not-evaluated")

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
  const persons = personIds(read.registry)
  const compiled = bindings
    .map(b => compile(persons, b))
    .filter(c => own === undefined || c.deny || c.grant.principal !== own)
    // Fully evaluated bindings first, so that one of them is named when it also decides.
    .sort((a, b) => Math.sign(a.parts.length) - Math.sign(b.parts.length))
  const evaluate = (list: readonly Compiled[]): { verdict: GrantDecision; hit?: Compiled } => {
    const verdict = evaluateGrants(list.map(c => c.grant), {
      principals,
      action: permission,
      scope: path,
      now: context.now,
      evaluateCondition: condition => holds(condition, identity.provider, context.now),
    })
    return { verdict, hit: verdict.inputIndex === undefined ? undefined : list[verdict.inputIndex] }
  }

  const { verdict, hit } = evaluate(compiled.filter(c => c.deny || c.parts.length === 0))
  if (verdict.decision === "allow") {
    return hit ? { allow: true, reason: "allowed", bindingId: hit.id, ...judged } : no("error")
  }
  if (verdict.reason === "explicit-deny") {
    return hit ? no(hit.parts.length === 0 ? "denied-by-binding" : "denied-unevaluated", hit.id) : no("error")
  }
  const unread = evaluate(compiled.filter(c => !c.deny && c.parts.length > 0))
  if (unread.verdict.decision === "allow") return no("not-evaluated", unread.hit?.id)
  return no(verdict.reason === "condition-failed" ? "condition-not-met" : "no-grant")
}

const string = (value: unknown): string => (typeof value === "string" ? value : "")

export function decide(request: AccessRequest): AccessDecision {
  let judged: Judged = { identity: { provider: "", subject: "" }, permission: "", path: "" }
  try {
    // Read once: what is judged is what the decision names.
    const { provider, subject } = request.identity
    const { permission, resource } = request
    judged = {
      identity: { provider: string(provider), subject: string(subject) },
      permission: string(permission),
      path: decodeResource(resource) ? resource : "",
    }
    return mint(judge(request, judged), request.context.now.getTime())
  } catch {
    return mint({ allow: false, reason: "error", ...judged }, NaN)
  }
}

/** Why: the very same function, so that what is explained is what is enforced. */
export const explain = decide
