/**
 * Typed inter-session messaging tools (AIP-46 §Session messages):
 * `message_send`, `message_reply`, `inbox_list`, `inbox_ack`, `inbox_wait`.
 * (`message_parent`, the original child→parent report tool, lives in
 * agent-tools.ts and routes through the same `registry.sendMessage`.)
 *
 * None of these is a delegation tool: they reach only tree neighbours
 * (child↔parent; siblings when `allowSiblings`) and grant no control over
 * the recipient. None takes a sender field — `from` is computed from the
 * gateway-verified caller identity and the session tree.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { join } from "node:path"

import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"

import type { Grant } from "@agentproto/policy"

import { DELIVERY_LEDGER_FILE, appendLedgerLine } from "@agentproto/delivery/ledger-writer"
import {
  shadowDeliveryGrant,
  type DeliveryApplyConfig,
  type Level,
} from "@agentproto/delivery"

import { sendMessageWithDeadRecipientRoute } from "./message-dead-route.js"
import { buildMessagingPermissionContext } from "./messaging-context.js"
import type { OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import { SessionRetiredError, retiredErrorWire, type SessionDescriptor, type SessionsRegistry } from "../sessions/contract.js"
import { TITLE_ADDRESS_PREFIX, resolveDesktopTitle } from "../desktop-row-info.js"
import type { DesktopListOptions } from "../conversations/desktop-conversations.js"
import { ANONYMOUS_SEND_RULE, REPLY_RULE, decide, isDesktopConversationRow, type PermissionContext } from "../permissions/permissions.js"
import { isExternalInboxOpen, isRetired } from "../automation/session-retirement.js"
import { warnPeerUnverified } from "../workspace-binding.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import { isWaitRelease, registerWaitAdapter } from "../tool-jobs/wait-adapters.js"
import {
  INBOX_WAKE_AFTER_MAX_MS,
  INBOX_WAKE_AFTER_MIN_MS,
  createInboxWaitAdapter,
  inboxFilterOf,
  pendingChildrenOf,
} from "./inbox-wait-adapter.js"
import { noSessionFrom, requestTurnOrigin } from "./turn-origin.js"
import {
  DECLARED_CC_ADDRESS,
  SHARED_CLAUDE_DESKTOP_ID,
  createSessionMessage,
  declaredSenderPrefix,
  messageFrom,
  MESSAGE_KINDS,
  MESSAGE_URGENCIES,
  type MessageFilter,
  type MessageKind,
  type MessageUrgency,
  replyToUnverifiedSenderPrefix,
  unverifiedSenderPrefix,
  type SessionMessage,
} from "./session-message.js"

/** `inbox_wait` bounds — stays under the MCP request timeout, like
 *  `session_monitor` (orchestration-tools.ts). */
export const INBOX_WAIT_MIN_MS = 1_000
export const INBOX_WAIT_MAX_MS = 49_000
export const INBOX_WAIT_DEFAULT_MS = 25_000

/** Kind → default urgency when the caller leaves it unset. A blocker or a
 *  question wants the recipient's attention inside its current turn
 *  (`steer`); everything else waits for the turn to end. */
export function defaultUrgencyForKind(kind: MessageKind): MessageUrgency {
  return kind === "blocker" || kind === "question" ? "steer" : "next-turn"
}

export interface RegisterMessageToolsOptions {
  registry: SessionsRegistry
  callerScope?: OrchestratorScope
  callerSessionId?: string
  /** `defaults.messaging.labelAddressing` - who may resolve `label:<x>` (default "tree"). */
  labelAddressing?: LabelAddressing
  /** `defaults.messaging.allowSiblings` - sibling↔sibling messages. Off by
   *  default. */
  allowSiblings?: boolean
  /** `defaults.messaging.allowSameWorkspace` - a session may message any
   *  other session of the SAME workspace, even without a tree edge. On by
   *  default. */
  allowSameWorkspace?: boolean
  /** `defaults.messaging.peerGroups` - groups of workspace slugs. A session
   *  may message any other session whose workspace slug sits in the SAME
   *  group, even without a tree edge and even when the same-workspace
   *  allowance is off. Empty (the default) = no cross-workspace link. */
  peerGroups?: readonly (readonly string[])[]
  /** `defaults.messaging.grants` - explicit AIP-38 `session:message` grants.
   *  A matching allow admits a pair the tree and switches refuse. */
  messagingGrants?: readonly Grant[]
  /** `defaults.messaging.peerBinding` - "slug" (default) or "verified". */
  peerBinding?: "slug" | "verified"
  /** cwd to registered workspace slug, for the verified peer binding. */
  workspaceOfCwd?: (cwd: string) => string | undefined
  /** `defaults.messaging.agentInterrupt: "allow"` — let a session sender's
   *  `interrupt` cancel the recipient's turn. Off by default (→ `steer`). */
  allowInterrupt?: boolean
  /** `defaults.messaging.anonymousSend` - "label" (default) or "block". */
  anonymousSend?: "block" | "label"
  /** Where `title:<text>` addresses read the Desktop conversation store (test seam). */
  desktopListOptions?: DesktopListOptions
  /** `mcp.noCallerIdentity` — how a call with no caller identity is handled.
   *  `block` (default) keeps the refusal; `accept` lets an identity-less
   *  `message_send` go out as the anonymous `claude-code` sender; `ask`
   *  parks that send on a human approval. */
  noCallerIdentity?: "block" | "ask" | "accept"
  /** Session event bus. When given, `inbox_wait` registers its wait adapter (a detached wait is woken by `session:message`). */
  sessionEvents?: SessionEventBus
  /** `ask` mode: raise a human approval for an identity-less send and
   *  resolve true only when it is approved. Absent ⇒ `ask` degrades to the
   *  `block` refusal (reported in the error text). */
  requestAnonymousMessageApproval?: (detail: AnonymousMessageApprovalDetail) => Promise<boolean>
  /** `delivery.apply` (K6 funnel). A `message.*` type opted in routes a
   *  message to a dead recipient to its live parent. Absent = off. */
  deliveryApply?: DeliveryApplyConfig
  /** Delivery ledger file for the lines the funnel writes (tests). Default
   *  `<AGENTPROTO_HOME or ~/.agentproto>/delivery-ledger.jsonl`. */
  ledgerPath?: string
}

/** What an `ask` approval gate is asked to allow. */
export interface AnonymousMessageApprovalDetail {
  to: string
  text: string
  kind: MessageKind
  urgency: MessageUrgency
}

export type ToolResult = {
  content: Array<{ type: "text"; text: string }>
  isError?: boolean
}

const ok = (body: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ ok: true, ...body }) }],
})
const fail = (code: string, text: string): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ ok: false, error: code, message: text }) }],
  isError: true,
})

const failRetired = (err: SessionRetiredError): ToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ ok: false, ...retiredErrorWire(err) }) }],
  isError: true,
})

const kindField = z.enum(MESSAGE_KINDS as [MessageKind, ...MessageKind[]])
const urgencyField = z.enum(MESSAGE_URGENCIES as [MessageUrgency, ...MessageUrgency[]])
/** A send request can never set the sender — the daemon attests it. Present
 *  in the schema only so a caller that tries is REJECTED (see `send`), not
 *  silently stripped. (`z.unknown()`, not `z.undefined()`: the latter has no
 *  JSON Schema form and would break `tools/list` for the whole gateway.) */
const noFromField = z
  .unknown()
  .optional()
  .describe("Not settable — leave it out: the daemon attests the sender from your session identity.")

/** A session an address can still reach: not retired, and either running or
 *  an external row whose inbox is open (the same test the session-follow
 *  delivery gate uses). */
export const isLiveRecipient = (d: SessionDescriptor): boolean =>
  !isRetired(d) && (d.status === "running" || d.status === "starting" || isExternalInboxOpen(d))

/** `label:<label>` resolves to the ONE live session whose immutable,
 *  operator-assigned `operatorLabel` equals `<label>` exactly (the notion
 *  `allowPromptFrom: "label:..."` and `session_labels` use; the mutable
 *  `label` a session or its spawner can set never matches). It only picks the
 *  target: the caller then runs its usual permission check on the resolved
 *  session, so a label never widens who can be reached. Any other `to` passes
 *  through unchanged. Shared by `message_send` and the drive tools
 *  (`agent_prompt` / `agent_interrupt` / `agent_kill`); `mayReach` decides
 *  which candidates an `ambiguous_label` error may name. */
export function resolveLiveLabelAddress(input: {
  registry: SessionsRegistry
  tool: string
  to: string
  mayReach: (d: SessionDescriptor) => boolean
  /** What the caller may not do to the hidden candidates, for the error text. */
  verb?: "message" | "drive"
  /** The calling session, when there is one. A label on a session that has a
   *  parent is a family name: it resolves only for that parent and the
   *  parent's other children. Without a caller, only root labels resolve. */
  callerId?: string
  /** `defaults.messaging.labelAddressing` (default "tree"). */
  defaultMode?: LabelAddressing
}): { id: string } | ToolResult {
  const { registry, tool, to, mayReach, verb = "message", callerId, defaultMode } = input
  if (!to.startsWith("label:")) return { id: to }
  const label = to.slice("label:".length)
  if (label.trim() === "") {
    return fail("invalid_label", `${tool}: \`label:\` needs a label after the colon.`)
  }
  const carriers = registry.list().filter(d => d.operatorLabel === label && isLiveRecipient(d))
  // Family names (label on a child) are visible inside their family only and
  // win over a root's operator label of the same name; root labels stay global.
  // The carrier's own policy decides who may resolve its name: "open" and
  // "operator" resolve for everyone, "tree" only inside the family.
  const visible = carriers.filter(
    d =>
      d.parentSessionId === undefined ||
      effectiveLabelAddressing(d, defaultMode) !== "tree" ||
      inLabelFamily(callerId, d, registry),
  )
  const family = visible.filter(
    d => d.parentSessionId !== undefined && effectiveLabelAddressing(d, defaultMode) === "tree",
  )
  const live = family.length > 0 ? family : visible
  if (live.length === 0) {
    const outside = carriers.length > 0
    return fail(
      "no_live_session_for_label",
      `${tool}: no live session carries the label "${label}"` +
        `${outside ? " that you may address by name (a label on a child session is a family name: only its parent and its siblings resolve it; address it by id from elsewhere)" : ""}. ` +
        "A killed or retired session never matches. " +
        "`label:` matches only the immutable operator label (policy `defaults.messaging.labelAddressing`: " +
        "open | tree | operator, or `agent_start.labelAddressing` per session). It is auto-stamped on sessions an " +
        "operator starts and, unless the policy is `operator`, on children a session spawns with `agent_start.label`; " +
        "the mutable label never matches. A supervisor can also label a child it owns with " +
        "`agent_set_operator_label`; otherwise address the session by id (`agent_start` returns it).",
    )
  }
  if (live.length > 1) {
    const reachable = live.filter(mayReach)
    const hidden = live.length - reachable.length
    const ids = reachable.map(d => d.id).join(", ")
    return fail(
      "ambiguous_label",
      `${tool}: ${live.length} live sessions carry the label "${label}"; none was picked. ` +
        `Address one by session id${ids ? `: ${ids}` : ""}` +
        `${hidden > 0 ? ` (${hidden} more you may not ${verb})` : ""}.`,
    )
  }
  return { id: live[0]!.id }
}

/** A label on a session with a parent is a protected family name: only that
 *  parent and the parent's other children (the labelled session's siblings)
 *  may resolve it. The labelled session itself is not "inside" (it never
 *  addresses itself by name). */
/** How a session's `operatorLabel` may be addressed by name:
 *  - `operator`: only labels an operator (or an owner, by `agent_set_operator_label`)
 *    stamped; resolves for everyone. Nothing is stamped from `agent_start.label` by a session.
 *  - `tree`: a child spawned with a label gets it as a protected family name,
 *    resolvable only by its parent and siblings, unique in the family.
 *  - `open`: like `tree` for stamping, but resolvable by everyone and with no
 *    uniqueness check (a clash is `ambiguous_label`). */
export type LabelAddressing = "open" | "tree" | "operator"
export const LABEL_ADDRESSING_DEFAULT: LabelAddressing = "tree"

export function effectiveLabelAddressing(
  d: Pick<SessionDescriptor, "labelAddressing">,
  defaultMode?: LabelAddressing,
): LabelAddressing {
  return d.labelAddressing ?? defaultMode ?? LABEL_ADDRESSING_DEFAULT
}

export function inLabelFamily(callerId: string | undefined, carrier: SessionDescriptor, registry?: SessionsRegistry): boolean {
  if (callerId === undefined || carrier.parentSessionId === undefined) return false
  if (callerId === carrier.parentSessionId) return true
  if (callerId === carrier.id) return false
  const caller = registry?.get(callerId)
  if (caller) return caller.parentSessionId === carrier.parentSessionId
  return false
}

/** Another non-archived session that already holds `label` where `target`
 *  would collide with it: for a child, a sibling (same parent) or a root
 *  carrying the same operator label; for a root, any holder. A predecessor of
 *  the target (continue/restart chain) is the same lineage, not a rival. */
export function findOperatorLabelHolder(
  registry: SessionsRegistry,
  target: Pick<SessionDescriptor, "id" | "parentSessionId" | "labelAddressing">,
  label: string,
  defaultMode?: LabelAddressing,
): SessionDescriptor | undefined {
  // "open": anyone may take any name, a clash surfaces at resolve time.
  if (effectiveLabelAddressing(target, defaultMode) === "open") return undefined
  const continuesInto = (d: SessionDescriptor, id: string): boolean => {
    for (let i = 0, cur: SessionDescriptor | undefined = d; i < 256 && cur?.continuedTo; i++) {
      if (cur.continuedTo === id) return true
      cur = registry.get(cur.continuedTo)
    }
    return false
  }
  return registry.list().find(d => {
    if (d.id === target.id || d.operatorLabel !== label || continuesInto(d, target.id)) return false
    if (target.parentSessionId === undefined || effectiveLabelAddressing(target, defaultMode) === "operator") return true
    return d.parentSessionId === undefined || d.parentSessionId === target.parentSessionId
  })
}

/** Compact wire view of a message for tool results. */
function view(m: SessionMessage): Record<string, unknown> {
  return {
    id: m.id,
    ts: m.ts,
    from: m.from,
    kind: m.kind,
    urgency: m.urgency,
    text: m.text,
    ...(m.data !== undefined ? { data: m.data } : {}),
    ...(m.replyTo ? { replyTo: m.replyTo } : {}),
    ...(m.replyAddress ? { replyAddress: m.replyAddress } : {}),
    ...(m.correlationId ? { correlationId: m.correlationId } : {}),
    ...(m.delivered ? { delivered: m.delivered } : {}),
  }
}

/** What `registerMessageTools` hands back: the exact send path of
 *  `message_send` (caller resolution, permission decision, anonymous-send
 *  policy, delivery funnel), for tools that send on the caller's behalf. */
export interface MessageSendApi {
  sendAsCaller(
    tool: string,
    toId: string,
    input: { text: string; kind?: MessageKind; urgency?: MessageUrgency },
  ): Promise<ToolResult>
}

export function registerMessageTools(server: McpServer, opts: RegisterMessageToolsOptions): MessageSendApi {
  const { registry, callerScope, callerSessionId, allowSiblings, allowInterrupt } = opts
  /** `defaults.messaging.allowSameWorkspace` - ON unless the operator turned
   *  it off. */
  const allowSameWorkspace = opts.allowSameWorkspace !== false
  /** `defaults.messaging.peerGroups` - the operator's workspace families.
   *  Empty (the default) = no cross-workspace link. */
  const peerGroups = opts.peerGroups ?? []
  /** `defaults.messaging.anonymousSend` - "label" unless the operator set "block". */
  const anonymousSendMode: "block" | "label" = opts.anonymousSend ?? "label"
  // One shared messaging context (messaging-context.ts) so the tools,
  // `POST /sessions/:id/messages` and `permissions_explain` cannot drift.
  const basePolicy: PermissionContext = buildMessagingPermissionContext({
    defaults: {
      allowSiblings: allowSiblings === true,
      allowSameWorkspace,
      peerGroups,
      peerBinding: opts.peerBinding ?? "slug",
      agentInterrupt: allowInterrupt ? "allow" : "deny",
      anonymousSend: anonymousSendMode,
      grants: opts.messagingGrants ?? [],
    },
    registry,
    ...(opts.workspaceOfCwd ? { workspaceOfCwd: opts.workspaceOfCwd } : {}),
  })

  /** The verified caller, or a tool error explaining why there's none. */
  const resolveCaller = (tool: string): SessionDescriptor | ToolResult => {
    const selfId = callerScope?.ownerSessionId ?? callerSessionId
    if (!selfId) {
      return fail(
        "no_caller_identity",
        `${tool}: cannot identify the calling session — this tool needs gateway ` +
          "access attributed to a session (a scoped orchestrator gateway, or a " +
          "daemon `/mcp` URL carrying `?callerSessionId=`).",
      )
    }
    const self = registry.get(selfId)
    if (!self) return fail("no_caller_identity", `${tool}: calling session "${selfId}" is not in the registry.`)
    return self
  }
  /** A declared sender is for the one shared, unverified identity only (the
   *  same boundary as `agent_start.parent`): any call that carries a real
   *  identity, or none, is refused rather than allowed to relabel itself. */
  const checkDeclaredSender = (tool: string, raw: string | undefined): ToolResult | undefined => {
    if (raw === undefined) return undefined
    if (callerScope !== undefined || rawCallerId !== SHARED_CLAUDE_DESKTOP_ID) {
      return fail(
        "declared_sender_refused",
        `${tool}: \`declaredSender\` is only for the shared unverified \`claude-desktop\` identity; ` +
          "this call " +
          (rawCallerId ? "is attributed to a session and" : "has no caller identity and") +
          " the daemon attests the sender itself. Omit `declaredSender`.",
      )
    }
    if (!DECLARED_CC_ADDRESS.test(raw)) {
      return fail(
        "invalid_declared_sender",
        `${tool}: from the shared \`claude-desktop\` identity, \`declaredSender\` must be your own ` +
          "declared Claude Code address `cc:<session_id>`.",
      )
    }
    return undefined
  }

  const isResult = (v: unknown): v is ToolResult =>
    typeof v === "object" && v !== null && "content" in v

  const noCallerIdentity = opts.noCallerIdentity ?? "block"
  /** The id this gateway was told about, if any (absence is the
   *  identity-less case `noCallerIdentity` governs). */
  const rawCallerId = callerScope?.ownerSessionId ?? callerSessionId

  /** `cc:<id>` is always a declared address; any other value that names a
   *  live session is one too; `msg_*` stays a message thread id. Anything
   *  else is rejected rather than silently reinterpreted. */
  const classifyReplyTo = (
    value: string,
    tool: string,
  ): { replyTo?: string; replyAddress?: string } | ToolResult => {
    if (value.startsWith("msg_")) return { replyTo: value }
    const declared = /^(?:cc:)?[A-Za-z0-9._-]{1,128}$/.test(value)
    if ((declared && value.startsWith("cc:")) || registry.get(value)) {
      return { replyAddress: value }
    }
    return fail(
      "invalid_reply_to",
      `${tool}: replyTo "${value}" is neither a message id (msg_…) nor a declared ` +
        "caller address (cc:<id> or a live session id).",
    )
  }

  const resolveLabelAddress = (
    tool: string,
    to: string,
    self: SessionDescriptor | undefined,
  ): { id: string } | ToolResult => {
    // List only sessions the caller may message, so the ambiguity error
    // cannot be used to enumerate sessions it has no relation to.
    const principal = self
      ? ({ kind: "session", session: self } as const)
      : ({ kind: "operator", via: "anonymous-local" } as const)
    return resolveLiveLabelAddress({
      registry,
      tool,
      to,
      ...(self ? { callerId: self.id } : {}),
      ...(opts.labelAddressing ? { defaultMode: opts.labelAddressing } : {}),
      mayReach: d => decide(principal, "session.message", { kind: "session", session: d } as const, basePolicy).allow,
    })
  }

  /** An identity-less client asks to send under `accept`/`ask`: only
   *  `message_send` may act, and always as the anonymous `claude-code`
   *  sender — never as a session. */
  const anonymousSend = async (
    tool: string,
    to: string,
    input: {
      text: string
      kind?: MessageKind
      urgency?: MessageUrgency
      replyTo?: string
      replyAddress?: string
      correlationId?: string
      data?: Record<string, unknown>
      from?: unknown
    },
  ): Promise<ToolResult> => {
    if (noCallerIdentity === "block") {
      return fail(
        "no_caller_identity",
        `${tool}: cannot identify the calling session. Config \`mcp.noCallerIdentity\` ` +
          "is \"block\"; set it to \"accept\" (or \"ask\") to allow an anonymous send.",
      )
    }
    const target = resolveLabelAddress(tool, to, undefined)
    if (isResult(target)) return target
    const toId = target.id
    const kind = input.kind ?? "report"
    const urgency = input.urgency ?? defaultUrgencyForKind(kind)
    if (noCallerIdentity === "ask") {
      const request = opts.requestAnonymousMessageApproval
      if (!request) {
        return fail(
          "no_caller_identity",
          `${tool}: config \`mcp.noCallerIdentity\` is \"ask\", but no approval channel ` +
            "is wired into this gateway; the send is refused.",
        )
      }
      let approved = false
      try {
        approved = await request({ to: toId, text: input.text, kind, urgency })
      } catch {
        approved = false
      }
      if (!approved) {
        return fail(
          "anonymous_not_approved",
          `${tool}: an identity-less send to "${toId}" was not approved.`,
        )
      }
    }
    return send(tool, undefined, toId, { ...input, kind, urgency }, true)
  }

  /** What an `accept` reader can do instead of reading a nonexistent inbox. */
  const anonymousReadHint = (tool: string): ToolResult =>
    ok({
      messages: [],
      anonymous: true,
      hint:
        `${tool}: this caller has no session identity, so it has no inbox to read. ` +
        "To receive replies, pass your own session id as `replyTo` on `message_send` " +
        "(cc:<id> or the session id) so the recipient knows where to address a reply; " +
        "read your inbox through your harness hook instead.",
    })

  /** One ledger line per funnel-applied send (the producer is `message`; the
   *  target stays the addressed session, `routedTo` names the parent that
   *  took it). Nothing is written while the funnel is off. */
  const writeFunnelLedger = (
    msg: SessionMessage,
    self: SessionDescriptor | undefined,
    targetId: string,
    r: { queued: boolean; delivered: { via: string } | null; refused?: "inbox-full" },
    routedTo: string | undefined,
  ): void => {
    const level: Level = msg.urgency === "fyi" ? 1 : msg.urgency === "next-turn" ? 2 : 3
    const outcome =
      r.refused !== undefined
        ? "dropped"
        : routedTo !== undefined
          ? "retargeted"
          : r.queued
            ? "queued"
            : r.delivered?.via === "inbox"
              ? "inbox"
              : "delivered"
    // The sender the recipient was shown, not a hard-coded anonymous label: a
    // job's creator and a proven human are named as themselves in the ledger.
    const sender = self?.id ?? msg.from.sessionId ?? (msg.from.relation === "human" ? "human" : "claude-code")
    appendLedgerLine(
      opts.ledgerPath ??
        join(agentprotoHome(), DELIVERY_LEDGER_FILE),
      {
        ts: new Date().toISOString(),
        producer: "message",
        subscriptionId: "message:tool",
        target: { kind: "session", id: targetId },
        eventId: msg.id,
        type: `message.${msg.kind ?? "message"}`,
        subject: sender,
        level,
        cap: 3,
        rule: "sender-urgency",
        applied: true,
        grant: shadowDeliveryGrant({ producer: {}, subject: sender, target: targetId }),
        outcome,
        ...(routedTo !== undefined ? { routedTo } : {}),
        messageId: msg.id,
      },
    )
  }

  /** Shared send path for `message_send` / `message_reply`. */
  const send = async (
    tool: string,
    self: SessionDescriptor | undefined,
    toId: string,
    input: {
      text: string
      kind?: MessageKind
      urgency?: MessageUrgency
      replyTo?: string
      replyAddress?: string
      correlationId?: string
      data?: Record<string, unknown>
      from?: unknown
      /** Validated `cc:<id>` from the shared `claude-desktop` caller. */
      declaredSender?: string
    },
    anonymous = false,
  ): Promise<ToolResult> => {
    if (input.from !== undefined) {
      return fail("from_not_settable", `${tool}: \`from\` is not settable — the daemon attests the sender.`)
    }
    const recipient = registry.get(toId)
    if (!recipient) return fail("no_such_session", `${tool}: session "${toId}" does not exist.`)
    // A job acts as the session that created it (marked unverified when that
    // session identity was only claimed), and a proven human operator is the
    // human — neither is an anonymous claude-code.
    const origin = requestTurnOrigin()
    const jobOrigin = self === undefined && origin?.kind === "session" && origin.job === true ? origin : undefined
    const jobCreatorId = jobOrigin?.sessionId
    const jobUnverified = jobOrigin !== undefined && jobOrigin.verified !== true
    if (jobCreatorId !== undefined) {
      const creator = registry.get(jobCreatorId)
      if (!creator) return fail("no_caller_identity", `${tool}: the session that created this job ("${jobCreatorId}") is gone; the send is refused.`)
      self = creator
    }
    const anonymousSender = anonymous && self === undefined && origin?.kind !== "human"
    // Who received the original: the caller, or — for the shared Claude Desktop
    // identity — the declared `cc:<id>` row that actually got the message.
    const receiverId = self ? (input.declaredSender ?? self.id) : undefined
    // A reply to a message the caller received is admitted whatever the
    // relation (permissions.ts REPLY_RULE) — to the original's attested
    // sender, or to the reply address that message declared; the context
    // carries both lookups.
    const policy: PermissionContext =
      self && receiverId && input.replyTo?.startsWith("msg_")
        ? {
            ...basePolicy,
            reply: {
              messageId: input.replyTo,
              // `decide()` passes the principal's own id; for the shared Desktop
              // identity the original sits on the declared `cc:` row instead.
              originalSenderOf: (id, mid) =>
                registry.findReceivedMessage(receiverId ?? id, mid)?.from.sessionId,
              replyAddressOf: (id, mid) => {
                const original = registry.findReceivedMessage(receiverId ?? id, mid)
                return original ? (original.replyAddress ?? original.from.declaredSender) : undefined
              },
            },
          }
        : basePolicy
    // One ACL for every messaging entry point (permissions.ts). An
    // identity-less caller is evaluated as the operator/human principal,
    // which is what it already is on the wire (the same principal an
    // unauthenticated local `/mcp` operator call gets); it is never any
    // session and never gains a session's grants.
    const principal = self
      ? ({ kind: "session", session: self } as const)
      : ({ kind: "operator", via: "anonymous-local" } as const)
    const resource = { kind: "session", session: recipient } as const
    const decision = decide(principal, "session.message", resource, policy)
    /** The message answers one the caller received — from this recipient, or
     *  at the reply address that message declared: it never interrupts. */
    const answersReceived =
      self !== undefined &&
      policy.reply !== undefined &&
      receiverId !== undefined &&
      (policy.reply.originalSenderOf(receiverId, policy.reply.messageId) === recipient.id ||
        policy.reply.replyAddressOf?.(receiverId, policy.reply.messageId) === recipient.id)
    /** The message being answered came from an unverified/anonymous sender: label the reply too. */
    const originalFrom =
      answersReceived && receiverId && input.replyTo ? registry.findReceivedMessage(receiverId, input.replyTo)?.from : undefined
    const originalUnverified = originalFrom?.unverified === true || originalFrom?.anonymous === true
    const replyToUnverified = self !== undefined && decision.rule === REPLY_RULE && originalUnverified
    const relation = decision.relation
    if (self && decision.allow && decision.relation === "granted" && decision.peerVerified === false) {
      warnPeerUnverified({
        senderId: self.id,
        recipientId: recipient.id,
        slug: self.workspaceSlug,
        rule: decision.rule,
      })
    }
    if (!decision.allow || !relation) {
      return fail(
        "forbidden_recipient",
        `${tool}: "${toId}" is not a tree neighbour you may message ` +
          `(allowed: your parent, your direct children` +
          `${allowSiblings ? ", your siblings" : ""}` +
          `${allowSameWorkspace ? ", or any session in your workspace that is not a tree sibling" : ""}` +
          `${peerGroups.length > 0 ? ", or any session in a workspace of your peer groups" : ""}). ` +
          `The same-workspace allowance is config \`defaults.messaging.allowSameWorkspace\` ` +
          `(currently ${allowSameWorkspace}); the cross-workspace allowance is config ` +
          `\`defaults.messaging.peerGroups\` (currently ${
            peerGroups.length > 0 ? `${peerGroups.length} group(s)` : "no group"
          }).`,
      )
    }
    const kind = input.kind ?? "report"
    const requestedUrgency = input.urgency ?? defaultUrgencyForKind(kind)
    // A reply admitted only by `messaging.reply` (to the attested sender or
    // to the declared reply address) is capped at steer: an interrupt is
    // never requested, whatever the caller asked.
    const urgency: MessageUrgency =
      (decision.rule === REPLY_RULE || (self !== undefined && isDesktopConversationRow(recipient))) &&
      requestedUrgency === "interrupt"
        ? "steer"
        : requestedUrgency
    // `defaults.messaging.anonymousSend: "label"`: an identity-less caller, or
    // a session sender admitted only because its identity is unverified, is
    // delivered with a visible text prefix and capped at steer. "block"
    // leaves an anonymous sender exactly as before (operator principal).
    const labelled =
      anonymousSendMode === "label" && (self
        ? decision.rule === ANONYMOUS_SEND_RULE || replyToUnverified || jobUnverified
        : anonymousSender)
    // The shared `claude-desktop` caller named its real Claude Code session.
    // Declared, never proven: it changes the header text and reply address
    // only; the permission checks above ran on the real caller identity, and
    // it can never interrupt.
    const declared = self ? input.declaredSender : undefined
    const labelPrefix = labelled
      ? replyToUnverified
        ? replyToUnverifiedSenderPrefix(originalFrom?.label ?? originalFrom?.sessionId)
        : unverifiedSenderPrefix(self ? (self.label ?? self.id) : "claude-code")
      : ""
    const textPrefix = declared
      ? declaredSenderPrefix(declared) + (replyToUnverified ? labelPrefix : "")
      : labelPrefix
    let msg: SessionMessage
    try {
      msg = createSessionMessage({
        to: recipient.id,
        from: self
          ? { ...messageFrom(self, relation), ...(jobUnverified ? { unverified: true } : {}), ...(declared ? { declaredSender: declared } : {}) }
          : noSessionFrom(registry, recipient),
        text: textPrefix + input.text,
        kind,
        urgency,
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        ...(input.replyAddress || declared ? { replyAddress: input.replyAddress ?? declared } : {}),
        ...(input.correlationId ? { correlationId: input.correlationId } : {}),
        ...(input.data !== undefined ? { data: input.data } : {}),
      })
    } catch (err) {
      return fail("invalid_message", `${tool}: ${err instanceof Error ? err.message : String(err)}`)
    }
    const provenance = self
      ? `${relation}:${self.id}`
      : origin?.kind === "human"
        ? `human:${origin.via}`
        : "anonymous:claude-code"
    try {
      const interrupt = decide(principal, "session.message.interrupt", resource, policy)
      const routed = await sendMessageWithDeadRecipientRoute(
        registry,
        msg,
        {
          source: provenance,
          origin: provenance,
          decision,
          ...(interrupt.allow && !labelled && !answersReceived && !declared ? { allowInterrupt: true } : {}),
        },
        opts.deliveryApply,
        parent => decide(principal, "session.message", { kind: "session", session: parent } as const, policy),
      )
      const r = routed.result
      if (routed.applied) writeFunnelLedger(msg, self, recipient.id, r, routed.routedTo)
      return ok({
        messageId: r.messageId,
        to: routed.routedTo ?? recipient.id,
        ...(routed.routedTo ? { routedFrom: recipient.id } : {}),
        relation: msg.from.relation,
        delivered: r.delivered,
        queued: r.queued,
        urgencyApplied: r.urgencyApplied,
        ...(r.wake ? { wake: r.wake } : {}),
        ...(r.desktopWake ? { desktopWake: r.desktopWake } : {}),
        ...(r.desktopWakeReason ? { desktopWakeReason: r.desktopWakeReason } : {}),
        ...(anonymousSender ? { anonymous: true, from: "claude-code" } : {}),
        ...(declared
          ? {
              declaredSender: declared,
              declaredNote: `delivered with a declared, unverified sender (${declared}); it is a claim, not proof, and the urgency is never interrupt`,
            }
          : {}),
        ...(labelled
          ? {
              ...(replyToUnverified ? { replyToUnverified: true } : { unverified: true }),
              note: `${
                replyToUnverified
                  ? "delivered as a reply to an unverified sender: the recipient sees the original sender as unverified"
                  : "delivered unverified: the recipient sees the sender as unverified"
              } and the urgency is capped at steer${
                r.urgencyApplied !== urgency ? ` ("${urgency}" delivered as "${r.urgencyApplied}")` : ""
              }`,
            }
          : {}),
        ...(self !== undefined && isDesktopConversationRow(recipient)
          ? {
              recipientUnverified: true,
              recipientNote: `"${recipient.id}" is a Claude Desktop conversation with a claimed, unverified identity; the message is capped at steer and is read when the chat calls inbox_list / inbox_wait (a shared claude-desktop row is read by every Desktop window)`,
            }
          : {}),
        ...(decision.rule === REPLY_RULE && recipient.kind === "external"
          ? {
              replyNote:
                self !== undefined &&
                policy.reply?.replyAddressOf?.(receiverId ?? self.id, policy.reply.messageId) === recipient.id
                  ? `reply delivered to the reply address the original message declared ("${recipient.id}", its inbox/hook); the address is a claim, not proof — the original's attested sender may be a shared identity`
                  : `reply delivered to the external row "${recipient.id}" (its inbox/hook); a shared identity does not record which real session sent the original`,
            }
          : {}),
        ...(!labelled && r.urgencyApplied !== urgency
          ? { note: `urgency "${urgency}" delivered as "${r.urgencyApplied}"` }
          : {}),
      })
    } catch (err) {
      if (err instanceof SessionRetiredError) return failRetired(err)
      return fail("not_delivered", `${tool}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const payloadShape = {
    text: z.string().min(1).describe("The message body (plain text)."),
    kind: kindField
      .optional()
      .describe("report (default) | question | blocker | done | notice."),
    urgency: urgencyField
      .optional()
      .describe(
        "fyi | next-turn | steer | interrupt. Default: steer for blocker/question, next-turn otherwise.",
      ),
    data: z.record(z.string(), z.unknown()).optional().describe("Optional structured payload (≤ 16 KB JSON)."),
    from: noFromField,
  }

  server.tool(
    "message_send",
    "Send a typed message to a tree neighbour (`to: \"parent\"` or a session id of your parent/" +
      "direct child), a same-workspace/peer-group session, or `label:<x>`/`title:<x>`. Not a " +
      "delegation tool; the daemon attests the sender. Details: tool_help {name:\"message_send\"}.",
    {
      to: z
        .string()
        .min(1)
        .describe(
          '\"parent\", a session id, \"label:<x>\", or \"title:<text>\" (one Claude Desktop conversation).',
        ),
      ...payloadShape,
      replyTo: z
        .string()
        .optional()
        .describe("Id of the message this answers; a cc:<id>/session id here becomes your declared reply address."),
      correlationId: z.string().optional().describe("Thread id (defaults to the first message's id)."),
      declaredSender: z
        .string()
        .optional()
        .describe(
          "Only from the shared `claude-desktop` identity: your own cc:<session_id>. Declared, not proven.",
        ),
    },
    async rawInput => {
      let input = rawInput
      if (input.to.startsWith(TITLE_ADDRESS_PREFIX)) {
        const r = await resolveDesktopTitle(
          input.to,
          id => registry.get(id)?.kind === "external",
          opts.desktopListOptions,
        )
        if (!r.ok) return fail(r.error, `message_send: ${r.message}`)
        input = { ...input, to: r.externalId }
      }
      const { declaredSender: rawDeclared, ...sendInput } = input
      const declaredRefusal = checkDeclaredSender("message_send", rawDeclared)
      if (declaredRefusal) return declaredRefusal
      const routed = input.replyTo !== undefined ? classifyReplyTo(input.replyTo, "message_send") : {}
      if (isResult(routed)) return routed
      const self = resolveCaller("message_send")
      if (isResult(self)) {
        // A known-caller-descriptor failure is a real refusal; only an
        // ABSENT identity is the case `mcp.noCallerIdentity` governs.
        if (rawCallerId) return self
        if (input.to === "parent") {
          return fail("no_parent", "message_send: this caller has no parent session.")
        }
        return anonymousSend("message_send", input.to, { ...sendInput, ...routed })
      }
      let toId = input.to
      if (toId === "parent") {
        if (!self.parentSessionId) {
          return fail("no_parent", "message_send: this session has no recorded parent.")
        }
        toId = self.parentSessionId
      } else {
        const target = resolveLabelAddress("message_send", toId, self)
        if (isResult(target)) return target
        toId = target.id
      }
      return send("message_send", self, toId, {
        ...sendInput,
        ...routed,
        ...(rawDeclared !== undefined ? { declaredSender: rawDeclared } : {}),
      })
    },
  )

  server.tool(
    "message_reply",
    "Reply to a message you received (by its id): routed back to the original " +
      "sender — or, when the original declared a reply address (reply-address / " +
      "declared-sender, e.g. cc:<id> from the shared Claude Desktop identity), to " +
      "that address — threaded on the same correlationId.",
    {
      replyTo: z.string().min(1).describe("Id of the message you're answering (msg_…)."),
      ...payloadShape,
      declaredSender: z
        .string()
        .optional()
        .describe(
          "Only from the shared `claude-desktop` identity: your own cc:<session_id>, the row that received the message. Declared, not proven.",
        ),
    },
    async input => {
      const declaredRefusal = checkDeclaredSender("message_reply", input.declaredSender)
      if (declaredRefusal) return declaredRefusal
      const self = resolveCaller("message_reply")
      if (isResult(self)) return self
      const original = registry.findReceivedMessage(input.declaredSender ?? self.id, input.replyTo)
      if (!original) {
        return fail(
          "unknown_message",
          `message_reply: you never received message "${input.replyTo}".` +
            (self.id === SHARED_CLAUDE_DESKTOP_ID && input.declaredSender === undefined
              ? " From a Claude Desktop conversation, pass `declaredSender: \"cc:<your session id>\"` " +
                "(the chat the message was addressed to), or answer with message_send."
              : ""),
        )
      }
      // The reply address the original DECLARED (a claim, never proof: a
      // `cc:<id>` row, or any session id the sender named) is where the sender
      // said a reply reaches it — for the shared Claude Desktop identity the
      // attested row is the SHARED inbox, while the declared `cc:` row is the
      // one chat that wrote. Prefer it when it names a live recipient; else
      // fall back to the attested sender.
      const declared = original.replyAddress ?? original.from.declaredSender
      const declaredRow = declared !== undefined ? registry.get(declared) : undefined
      const toId =
        declaredRow && isLiveRecipient(declaredRow)
          ? declared!
          : original.from.sessionId
      if (!toId) {
        return fail(
          "no_reply_route",
          `message_reply: "${input.replyTo}" came from the ${original.from.relation}, not a session — there is no one to route a reply to.`,
        )
      }
      const { declaredSender: replyDeclared, ...replyInput } = input
      return send("message_reply", self, toId, {
        ...replyInput,
        ...(replyDeclared !== undefined ? { declaredSender: replyDeclared } : {}),
        correlationId: original.correlationId ?? original.id,
      })
    },
  )

  const filterShape = {
    from: z
      .union([z.literal("children"), z.array(z.string().min(1))])
      .optional()
      .describe('Sender session ids, or "children" for any of your direct children.'),
    kind: z.array(kindField).optional().describe("Only these kinds."),
    correlationId: z.string().optional().describe("Only this thread."),
  }
  const toFilter = inboxFilterOf

  server.tool(
    "inbox_list",
    "List the messages waiting in your inbox (not yet consumed by a turn, an " +
      "`inbox_wait`, or `inbox_ack`), oldest first. Reading does not ack.",
    {
      ...filterShape,
      limit: z.number().int().min(1).max(200).optional().describe("Newest N only."),
    },
    async input => {
      const self = resolveCaller("inbox_list")
      if (isResult(self)) {
        if (!rawCallerId && noCallerIdentity === "accept") return anonymousReadHint("inbox_list")
        return self
      }
      const msgs = registry.listInbox(self.id, {
        ...toFilter(input),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      })
      return ok({ messages: (msgs ?? []).map(view) })
    },
  )

  server.tool(
    "inbox_ack",
    "Acknowledge (remove) messages from your inbox — by id, or \"all\". An acked " +
      "message still waiting to be delivered as a turn is dropped from that queue " +
      "too. History stays in your transcript. Set `noop: true` when you looked and " +
      "there is nothing to do: it lets the host record this wake as a silent turn " +
      "instead of mistaking your ack for work.",
    {
      ids: z
        .union([z.literal("all"), z.array(z.string().min(1)).min(1)])
        .describe('Message ids to ack, or "all".'),
      noop: z
        .boolean()
        .optional()
        .describe(
          'Set true when you looked and there is nothing to do. Only meaningful ' +
            'when this call actually acks at least one message; the host records ' +
            'it, never the message text.',
        ),
    },
    async input => {
      const self = resolveCaller("inbox_ack")
      if (isResult(self)) {
        if (!rawCallerId && noCallerIdentity === "accept") {
          const read = anonymousReadHint("inbox_ack")
          return ok({ ...JSON.parse(read.content[0]!.text), acked: [], noop: input.noop === true })
        }
        return self
      }
      const noop = input.noop === true
      const before = noop ? (registry.listInbox(self.id) ?? []) : []
      const result = registry.ackInbox(self.id, input.ids)
      if (noop && result.acked.length > 0) {
        const acked = new Set(result.acked)
        registry.recordNoopAck(self.id, before.filter(m => acked.has(m.id)))
      }
      return ok(result)
    },
  )

  server.tool(
    "inbox_wait",
    "Block until a message matching the filter arrives (returns at once if one is " +
      "already in your inbox), or the timeout passes. Use it to supervise children " +
      "WITHOUT ending your turn. Matching messages are returned here and never also injected as a turn. " +
      "If the wait is still open after the detach threshold, the call returns a job and you are woken " +
      "by a report when the first matching message arrives (the report names it and does not consume it; " +
      "`fyi` messages never wake a detached wait) or after `wakeAfterMs`. " +
      "`timeoutMs` bounds only the blocking part.",
    {
      ...filterShape,
      timeoutMs: z
        .number()
        .int()
        .min(INBOX_WAIT_MIN_MS)
        .max(INBOX_WAIT_MAX_MS)
        .optional()
        .describe(`Max wait, ms (default ${INBOX_WAIT_DEFAULT_MS}).`),
      ack: z.boolean().optional().describe("Ack returned messages (default true)."),
      wakeAfterMs: z
        .number()
        .int()
        .min(INBOX_WAKE_AFTER_MIN_MS)
        .max(INBOX_WAKE_AFTER_MAX_MS)
        .optional()
        .describe(
          "Only when the call detaches: time the job out after this many ms, listing the children still working (default: no limit).",
        ),
    },
    async (input, extra) => {
      const self = resolveCaller("inbox_wait")
      if (isResult(self)) {
        if (!rawCallerId && noCallerIdentity === "accept") {
          const read = anonymousReadHint("inbox_wait")
          return ok({ ...JSON.parse(read.content[0]!.text), timedOut: false, pendingChildren: [] })
        }
        return self
      }
      const signal = (extra as { signal?: AbortSignal } | undefined)?.signal
      const r = await registry.waitForMessages(self.id, toFilter(input), {
        timeoutMs: input.timeoutMs ?? INBOX_WAIT_DEFAULT_MS,
        ...(input.ack !== undefined ? { ack: input.ack } : {}),
        ...(signal ? { signal } : {}),
      })
      // Released at the detach threshold: nothing was consumed, so there is nothing to return. A message
      // the waiter had already taken is a genuine result and is returned below.
      if (isWaitRelease(signal) && r.messages.length === 0) throw signal!.reason
      // Children still working — so a supervising loop knows when to stop.
      const pendingChildren = pendingChildrenOf(registry, self.id)
      return ok({ messages: r.messages.map(view), timedOut: r.timedOut, pendingChildren })
    },
  )
  if (opts.sessionEvents) {
    registerWaitAdapter("inbox_wait", createInboxWaitAdapter({ registry, sessionEvents: opts.sessionEvents }))
  }
  return {
    async sendAsCaller(tool, toId, input) {
      const self = resolveCaller(tool)
      if (isResult(self)) {
        // Same split as `message_send`: a known caller that failed is a
        // refusal, only an absent identity is what `noCallerIdentity` governs.
        if (rawCallerId) return self
        return anonymousSend(tool, toId, input)
      }
      return send(tool, self, toId, input)
    },
  }
}
