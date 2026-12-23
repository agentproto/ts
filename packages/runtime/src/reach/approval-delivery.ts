/**
 * The `approvals.routing` delivery: how the REACH router turns one
 * `approval:requested` into channels, an approver filter and an undelivered
 * policy, and how an `approver: "agent" | "any"` approval reaches the
 * delegate sessions that may decide it.
 *
 * The pure half (`resolveApprovalDelivery`) maps one record over the routing
 * table (`approval-routing.ts`, the same resolver the explain surface uses):
 * a line gives the channel ids, in line order, plus the undelivered policy;
 * no line falls back to the whole owner route, the pre-routing behaviour.
 * A line that resolved to no channel is the session chat surface only: the
 * approval stays visible there and in the approvals list, and the router
 * treats that as a designed delivery, not a failure.
 *
 * The `approver` field rides on the request (copied from `tools.modes` or
 * given by the producer). `human` announces on the line's channels only.
 * `agent` never announces over a channel: the ask is delivered, as a daemon
 * message in the inbox, to the live sessions whose daemon-attested launch
 * operator (`SessionDescriptor.operator`) holds an AIP-38 `approval:decide`
 * grant covering the request's target — the same check `decideByDelegate`
 * applies, so a message received never opens a door the decide call would
 * refuse. `any` announces to the humans AND delivers to the delegates; the
 * engine's synchronous transition makes the first decision win. Nothing
 * ever falls back to a more permissive mode: an `agent` approval with no
 * reachable delegate stays pending until it expires.
 *
 * The host half (`createApprovalDeliveryHost`) reads the live config per
 * call, so a routing change and a grant change apply on the next approval
 * with nothing to reload. A malformed or refused table never widens the
 * delivery: it logs and falls back to the whole route with `wait`.
 */

import type { DelegationGrant, ApprovalsEngine } from "../approvals/engine.js"
import { isRequesterOperator } from "../approvals/record-identity.js"
import { announceTargets } from "../approvals/responders/steps.js"
import { targetsOfRecord } from "../approvals/responders/runtime.js"
import { delegateCallerOfSession, configDelegationResolver } from "../approvals/delegate-tool.js"
import type { ApprovalApprover, ApprovalRecord } from "../approvals/types.js"
import { loadConfig, type AgentprotoConfig } from "../config/config.js"
import { targetOfKind } from "../permissions/target-id.js"
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import {
  loadApprovalRouting,
  reachRoutesForPrincipal,
  resolveApprovalRouting,
  type ApprovalRouteEntryRef,
  type ApprovalRoutingConfig,
  type ApprovalUndelivered,
} from "./approval-routing.js"
import type { ReachRouterOptions } from "./router.js"

/** What the router delivers for one approval. */
export interface ResolvedApprovalDelivery {
  /** The route adapter ids to announce on, in line order, when a line fixes
   *  the channels. An empty list is the session chat surface only. Absent:
   *  no line fixed any — the router falls back to the whole owner route. */
  channels?: string[]
  /** Who may answer: `human`, `agent` or `any` (`human` when the request
   *  carried none). */
  approver: ApprovalApprover
  /** What an unacknowledged delivery does: `wait` keeps the approval open,
   *  `deny` refuses it past the delivery floor. */
  onUndelivered: ApprovalUndelivered
}

/** The whole-owner-route fallback: the pre-routing behaviour. */
export const FULL_ROUTE_DELIVERY: ResolvedApprovalDelivery = {
  approver: "human",
  onUndelivered: "wait",
}

/**
 * Map one record over the routing table. Pure: reads only the given table
 * and record, so a settings change applies on the next call with nothing to
 * reload. A record with no derivable target can match no line, so it takes
 * the whole-route fallback.
 */
export function resolveApprovalDelivery(
  routing: ApprovalRoutingConfig | undefined,
  record: ApprovalRecord,
): ResolvedApprovalDelivery {
  const approver = record.approver ?? "human"
  const target = record.target ?? targetOfKind(record.kind)
  if (target === undefined) return { ...FULL_ROUTE_DELIVERY, approver }
  const resolved = resolveApprovalRouting(routing, { target, principal: "owner" })
  if (resolved.channelsFixed !== true) return { approver, onUndelivered: resolved.onUndelivered }
  return { channels: resolved.channels, approver, onUndelivered: resolved.onUndelivered }
}

/** The slice of a session descriptor the delegate delivery needs. */
export interface ApprovalDeliverySession {
  id: string
  kind: string
  status: string
  /** The liveness the sessions registry stamps at read time. */
  alive?: boolean
  operator?: string
  model?: string
}

/** The slice of the sessions registry the delegate delivery needs. */
export interface ApprovalDeliverySessions {
  list(opts?: { includeArchived?: boolean }): readonly ApprovalDeliverySession[]
  sendMessage(message: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
}

export interface CreateApprovalDeliveryHostOptions {
  /** The live daemon config, re-read per resolution. Default: the daemon's
   *  own config loader. */
  loadConfig?: () => Promise<AgentprotoConfig>
  /** The owner's route entries the daemon built at boot (the same list the
   *  channel validation and the legacy conversion read). */
  route?: readonly ApprovalRouteEntryRef[]
  /** The delegation check `decideByDelegate` itself applies, over the live
   *  grants. Absent: no delegate delivery at all — never a human-channel
   *  fallback. */
  resolveDelegation?: (operator: string, target: string) => Promise<DelegationGrant | undefined>
  sessions: ApprovalDeliverySessions
  /** One line per problem worth the operator's eye. */
  onError?: (err: unknown) => void
}

export interface ApprovalDeliveryHost {
  /** The delivery the REACH router applies to one record. */
  resolve(record: ApprovalRecord): Promise<ResolvedApprovalDelivery>
  /** Deliver an `approver: agent | any` approval into each qualifying live
   *  delegate session's inbox. Returns the session ids it reached. */
  deliverToDelegates(record: ApprovalRecord): Promise<string[]>
}

const line = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The one daemon message a delegate session receives for an approval. */
function delegateText(record: ApprovalRecord, target: string): string {
  return [
    `[Approval to decide as a delegate agent] ${record.title}`,
    `Id: ${record.id}`,
    `Target: ${target}`,
    `Decide it with approval_decide_delegated (id, verdict approve, deny, or decline when in doubt).`,
  ].join("\n")
}

export function createApprovalDeliveryHost(opts: CreateApprovalDeliveryHostOptions): ApprovalDeliveryHost {
  const loadCfg = opts.loadConfig ?? loadConfig
  return {
    async resolve(record: ApprovalRecord): Promise<ResolvedApprovalDelivery> {
      const approver = record.approver ?? "human"
      const config = await loadCfg()
      const route = reachRoutesForPrincipal(config, "owner")
      let routing: ApprovalRoutingConfig | undefined
      try {
        const loaded = loadApprovalRouting(config, route ? { route } : {})
        for (const warning of loaded.warnings) opts.onError?.(`reach: ${warning}`)
        routing = loaded.routing
      } catch (err) {
        // A malformed or refused table must never widen the delivery: the
        // whole-route fallback waits, it does not deny.
        opts.onError?.(`reach: ${line(err)}`)
        routing = undefined
      }
      return resolveApprovalDelivery(routing, record)
    },
    async deliverToDelegates(record: ApprovalRecord): Promise<string[]> {
      // Only the current responder is announced: the designated operator, the pending group members, or any delegate.
      const current = announceTargets(record)
      if (!current.anyDelegate && current.operators.length === 0) return []
      if (!opts.resolveDelegation) return []
      const target = record.target ?? targetOfKind(record.kind)
      if (target === undefined) return []
      const covered = targetsOfRecord(record)
      const reached: string[] = []
      for (const desc of opts.sessions.list()) {
        if (desc.alive !== true) continue
        // The requester never receives its own request to decide.
        if (desc.id === record.originSessionId) continue
        const caller = delegateCallerOfSession(desc.id, desc)
        if (caller?.operator === undefined) continue
        if (isRequesterOperator(record, caller.operator)) continue
        if (!current.anyDelegate && !current.operators.includes(caller.operator)) continue
        let grant: DelegationGrant | undefined
        try {
          // The delegation must cover the target and every subject, as the answer will require.
          const found = await Promise.all(covered.map(t => opts.resolveDelegation!(caller.operator!, t)))
          grant = found.every(g => g !== undefined) ? found[0] : undefined
        } catch (err) {
          opts.onError?.(`reach: ${line(err)}`)
          continue
        }
        if (grant === undefined) continue
        try {
          await opts.sessions.sendMessage(
            createSessionMessage({
              to: desc.id,
              from: { relation: "system" },
              text: delegateText(record, target),
              kind: "question",
              urgency: "next-turn",
            }),
            { source: `approval:${record.id}` },
          )
          reached.push(desc.id)
        } catch (err) {
          opts.onError?.(`reach: ${line(err)}`)
        }
      }
      return reached
    },
  }
}

export interface CreateApprovalRouterDeliveryOptions extends CreateApprovalDeliveryHostOptions {
  /** The engine the `onUndelivered: "deny"` policy refuses through (the same
   *  instance the router and every surface share). */
  engine: Pick<ApprovalsEngine, "denyUndelivered">
}

/** The REACH router options one daemon wires for the `approvals.routing`
 *  delivery: the resolver, the delegate delivery and the `deny` policy,
 *  over the host above. */
export function createApprovalRouterDelivery(
  opts: CreateApprovalRouterDeliveryOptions,
): Pick<ReachRouterOptions, "delivery" | "deliverToDelegates" | "deny"> {
  const host = createApprovalDeliveryHost({
    ...opts,
    resolveDelegation: opts.resolveDelegation ?? configDelegationResolver(opts.loadConfig),
  })
  return {
    delivery: record => host.resolve(record),
    deliverToDelegates: record => host.deliverToDelegates(record),
    deny: (approvalId, reason) => opts.engine.denyUndelivered(approvalId, reason),
  }
}
