/**
 * "May this person speak to this agent?": the read a client application calls to
 * answer one person and one agent, yes or no.
 *
 * It is the decision the host already enforces (`decide()`), on one permission
 * and one resource: a person speaks to an agent through the line that gives it.
 * So a line says yes, no line says no, a deny wins over an allow, and this version
 * still refuses what it cannot read whole. Nothing here is a second register of
 * rights: the answer is the same function, on `agent.message.send` and on
 * `host/agents/<agent>`.
 *
 * The owner of the host reaches its agents too, through the owner line on `host`
 * and no line of their own (the tree covers what it holds), so adding a person
 * never takes the owner's way in away.
 *
 * A person is an opaque id plus an account a channel proved: never a displayed
 * name, never what a page or a message says. The pair must be on that person's
 * record, active; the pair of someone else is refused as such, and an unreadable
 * account as unknown. No channel is named here: the channel an answer is read
 * against is the one the account came through, whatever it is.
 *
 * The records are read by the caller and handed in as read, so a line removed is
 * gone from the next answer, and an absent or unusable file is answered apart
 * from a refusal (`records`), never as a plain no.
 */

import { decide, type AccessReason } from "./decide.js"
import type { AccessRegistry } from "./format.js"
import type { ProvedIdentity } from "./identity.js"
import type { RegistryRead } from "./read.js"
import { encodeResource } from "./resource-path.js"

/** Speaking to an agent: one act, one name. */
export const SPEAK_PERMISSION = "agent.message.send"

/** What this version could make of the records. Unknown is not a refusal: it is no answer at all. */
export type SpeakRecords = "read" | "missing" | "unreadable"

export type SpeakReason =
  | "allowed"
  | "no-line"
  /** An allow says yes but holds a part this version cannot read whole: it grants nothing. */
  | "line-not-evaluated"
  | "denied-by-line"
  | "condition-not-met"
  | "person-unknown"
  | "person-disabled"
  /** The account is on nobody's record. */
  | "identity-unknown"
  /** The account is on that person's record, but suspended or still pending. */
  | "identity-not-active"
  | "identity-of-another-person"
  | "records-missing"
  | "records-unreadable"
  | "invalid-request"

export interface SpeakRequest {
  /** What `readAccessRegistry()` returned, this time. A copy kept from an earlier read answers for an earlier file. */
  registry: RegistryRead
  /** The person, by the opaque id the records give them. Never a displayed name. */
  person: string
  /** Who the channel proved is asking: the pair it holds, not what a page or a message says. */
  identity: ProvedIdentity
  /** The agent, by id. */
  agent: string
  context: { now: Date }
}

export interface SpeakAnswer {
  allow: boolean
  reason: SpeakReason
  /** Distinct from `reason`: whether the answer rests on records, and if not, what became of them. */
  records: SpeakRecords
  /** The person and the agent judged, by id, as asked. */
  person: string
  agent: string
  /** The resource the decision was made on; empty when the request named none this version can write. */
  path: string
  /** The line that decided, when one did. */
  bindingId?: string
}

/** An agent id is one name: no separator, no escape, so that a path holds it as one segment. */
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

/** The resource of an agent, or `undefined` for an id no path can name. */
export function speakPath(agent: unknown): string | undefined {
  if (typeof agent !== "string" || !AGENT_ID_RE.test(agent)) return undefined
  try {
    return encodeResource({ kind: "agent", agent })
  } catch {
    return undefined
  }
}

/** Every reason `decide()` can give, said in the words of this read. */
const SAID: Readonly<Record<AccessReason, SpeakReason>> = {
  allowed: "allowed",
  "no-grant": "no-line",
  "denied-by-binding": "denied-by-line",
  "denied-unevaluated": "denied-by-line",
  "not-evaluated": "line-not-evaluated",
  "condition-not-met": "condition-not-met",
  "person-disabled": "person-disabled",
  "registry-missing": "records-missing",
  "registry-invalid": "records-unreadable",
  "agent-not-evaluated": "invalid-request",
  "invalid-request": "invalid-request",
  error: "invalid-request",
}

type Whose = "ok" | "identity-unknown" | "identity-not-active" | "identity-of-another-person"

/** What the records say of this pair: whose account it is, and whether it still holds. */
function whose(registry: AccessRegistry, person: string, identity: ProvedIdentity): Whose {
  for (const other of registry.persons) {
    const record = other.identities.find(i => i.provider === identity.provider && i.subject === identity.subject)
    if (record === undefined) continue
    if (other.id !== person) return "identity-of-another-person"
    return record.state === "active" ? "ok" : "identity-not-active"
  }
  return "identity-unknown"
}

export function speak(request: SpeakRequest): SpeakAnswer {
  const person = typeof request.person === "string" ? request.person : ""
  const agent = typeof request.agent === "string" ? request.agent : ""
  const path = speakPath(request.agent) ?? ""
  const { registry, identity } = request
  const records: SpeakRecords = registry.state === "ok" ? "read" : registry.state === "missing" ? "missing" : "unreadable"
  const no = (reason: SpeakReason, bindingId?: string): SpeakAnswer => ({
    allow: false,
    reason,
    records,
    person,
    agent,
    path,
    ...(bindingId === undefined ? {} : { bindingId }),
  })

  if (registry.state !== "ok") return no(registry.state === "missing" ? "records-missing" : "records-unreadable")
  if (person === "" || path === "" || identity.provider === "" || identity.subject === "") return no("invalid-request")

  const onRecord = registry.registry.persons.find(p => p.id === person)
  if (onRecord === undefined) return no("person-unknown")
  if (onRecord.state === "disabled") return no("person-disabled")
  const account = whose(registry.registry, person, identity)
  if (account !== "ok") return no(account)

  const decision = decide({
    registry,
    identity,
    permission: SPEAK_PERMISSION,
    resource: path,
    context: request.context,
    agent: null,
  })
  const reason = SAID[decision.reason]
  if (reason !== "allowed") return no(reason, decision.bindingId)
  return { allow: true, reason, records, person, agent, path, ...(decision.bindingId === undefined ? {} : { bindingId: decision.bindingId }) }
}
