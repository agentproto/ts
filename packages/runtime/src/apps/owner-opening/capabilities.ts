/**
 * The capability list: what this caller may do, for a page to show or grey out. It is information for display and never an authorization; every
 * call is judged again when it is made.
 *
 * Nothing here decides. Each name has one WITNESS call, and its value is the answer of the function that judges real calls: `decideOwnerDoor`
 * (`http/routes/owner-call.ts`) for an owner key, the scoped-mode check of the dispatcher (`apps/link-scope-args.ts`) for a link-session token.
 * What comes after that door can still stop a call listed as possible: a host approval rule, the action gate, an approval card.
 */

import type { InstalledApp } from "../registry.js"
import { appLinkApprovalRefusal, linkScopeClaims } from "../link-gate.js"
import { scopeLinkCall } from "../link-scope-args.js"
import { pageOnlyRefusal } from "../page-only/index.js"
import { appToolCallRefusal } from "../tool-call-refusal.js"
import type { OwnerRefusalWhere } from "./closed-set.js"

/** Stands for "some session" in a witness call of a list that is not about one session. */
export const WITNESS_SESSION = "sess_capability_witness"

type Witness = readonly [tool: string, args: (session: string) => Record<string, unknown>]
const none = (): Record<string, unknown> => ({})
const session = (sessionId: string): Record<string, unknown> => ({ sessionId })
const withSession = (more: Record<string, unknown>) => (sessionId: string): Record<string, unknown> => ({ sessionId, ...more })
const fixed = (args: Record<string, unknown>) => (): Record<string, unknown> => args

/** The fixed vocabulary: a dotted name is a nested field of `can`. */
export const CAPABILITY_WITNESSES = {
  listSessions: ["session_list", none],
  readConversation: ["conversation_read", id => ({ idOrName: id })],
  createSession: ["agent_start", fixed({ adapter: "witness", prompt: "witness" })],
  prompt: ["agent_prompt", withSession({ prompt: "witness" })],
  message: ["message_send", id => ({ to: id })],
  interrupt: ["agent_interrupt", session],
  stop: ["agent_kill", session],
  markDone: ["agent_kill", withSession({ outcome: "completed" })],
  restart: ["session_restart", session],
  continueFresh: ["session_continue_fresh", session],
  rename: ["session_rename", withSession({ label: "witness" })],
  archive: ["session_archive", session],
  pin: ["session_set_pinned", withSession({ pinned: true })],
  compact: ["session_compact", session],
  setModel: ["agent_set_model", withSession({ model: "witness" })],
  setEffort: ["agent_set_effort", withSession({ effort: "witness" })],
  setPosture: ["agent_set_posture", withSession({ posture: "witness" })],
  "queue.read": ["session_queue_list", session],
  "queue.deliver": ["session_queue_deliver", withSession({ queueId: "witness" })],
  "queue.promote": ["session_queue_promote", withSession({ queueId: "witness" })],
  "queue.drop": ["session_queue_drop", withSession({ queueId: "witness" })],
  "permissions.read": ["permissions_list", none],
  "permissions.answer": ["permissions_respond", fixed({ id: "witness" })],
  usage: ["usage_rollup", fixed({ groupBy: ["adapter"] })],
  sessionUsage: ["session_usage", session],
  artifacts: ["session_artifact_list", session],
  activity: ["activities_list", none],
  settings: ["config_get", none],
  "tasks.read": ["task_list", none],
  "tasks.create": ["task_create", fixed({ title: "witness" })],
  "tasks.update": ["task_update", fixed({ id: "witness" })],
  "presets.read": ["user_preset_list", none],
  "presets.save": ["user_preset_save", fixed({ name: "witness" })],
  "presets.delete": ["user_preset_delete", fixed({ id: "witness" })],
  "accounts.read": ["auth_profile_list", none],
  "accounts.write": ["auth_profile_update", fixed({ id: "witness" })],
  "schedule.read": ["cron_list", none],
  "schedule.create": ["cron_create", none],
  "schedule.update": ["cron_update", fixed({ id: "witness" })],
  "schedule.delete": ["cron_delete", fixed({ id: "witness" })],
  "schedule.run": ["cron_run", fixed({ id: "witness" })],
  approvals: ["approval_consume", fixed({ id: "witness" })],
  pair: ["pair_confirm", none],
  accessSettings: ["config_set", none],
  tunnels: ["tunnel_create", none],
} as const satisfies Record<string, Witness>

export type CapabilityName = keyof typeof CAPABILITY_WITNESSES

export interface CapabilityHeader {
  /** `guest`: the screen only. `link`: a link-session token, which is never the owner's access. */
  access: "owner" | "guest" | "link"
  /** Set by the daemon from the nature of the credential it verified, never from anything a page says. */
  channel: string
  /** Key lists only: the key was opened from the host's own button. */
  fromButton?: boolean
  appId: string
  /** Set when the list holds for that one session only. */
  sessionId?: string
}

export interface CapabilityList extends CapabilityHeader {
  can: Record<string, boolean | Record<string, boolean>>
  /** For some refused entries of an owner key, where the gesture is done. Keys are the dotted names. */
  where?: Partial<Record<CapabilityName, OwnerRefusalWhere>>
}

export type CapabilityAnswer = { can: boolean; where?: OwnerRefusalWhere }

/** Asks `judge` the witness call of every name. `sessionId`: the one session a link token is about. */
export async function buildCapabilities(
  header: CapabilityHeader,
  sessionId: string | undefined,
  judge: (tool: string, args: Record<string, unknown>, name: CapabilityName) => Promise<CapabilityAnswer>,
): Promise<CapabilityList> {
  const can: CapabilityList["can"] = {}
  const where: NonNullable<CapabilityList["where"]> = {}
  for (const [name, [tool, args]] of Object.entries(CAPABILITY_WITNESSES) as Array<[CapabilityName, Witness]>) {
    const answer = await judge(tool, args(sessionId ?? WITNESS_SESSION), name)
    const [head, tail] = name.split(".") as [string, string?]
    if (tail === undefined) can[head] = answer.can
    else ((can[head] ??= {}) as Record<string, boolean>)[tail] = answer.can
    if (!answer.can && answer.where !== undefined) where[name] = answer.where
  }
  return { ...header, ...(sessionId === undefined ? {} : { sessionId }), can, ...(Object.keys(where).length > 0 ? { where } : {}) }
}

/** What the approvals route holds a link to, for the one approval its token names (`approvals/http.ts`). */
export interface LinkApprovalFacts {
  actorIds: readonly string[]
  botAliases: readonly string[]
  pageApp: string
  /** A link decides through a channel: with none wired, every decision is refused. */
  channelWired: boolean
}

/** What a link-session token may do: its app's `ui.toolScope`, and the one approval it names. Never anything of the owner key's. */
export async function linkCapabilities(input: {
  app: InstalledApp | undefined
  /** The app id of the route the token is used on. */
  appId: string
  /** The app the token was minted for. */
  tokenAppId: string
  channel: string
  /** The claims of the verified session token, as signed. */
  claims: Readonly<Record<string, string>>
  approvals?: LinkApprovalFacts
}): Promise<CapabilityList> {
  const claims = linkScopeClaims(input.claims)
  const { sessionId, approvalId } = claims
  const toolScope = input.app?.ui?.toolScope ?? {}
  // A permission parked by the token's own session: the one the ownership check of the dispatcher lets through.
  const deps = { findPendingPermission: () => (sessionId === undefined ? undefined : { sessionId }) }
  return buildCapabilities({ access: "link", channel: input.channel, appId: input.appId }, sessionId, async (tool, args, name) => {
    if (name === "approvals") {
      const facts = input.approvals
      if (!facts?.channelWired || approvalId === undefined) return { can: false }
      const auth = { appId: input.tokenAppId, claims, ...(claims.telegramUserId ? { telegramUserId: claims.telegramUserId } : {}) }
      return { can: appLinkApprovalRefusal({ action: "decide", approvalId, auth }, facts.actorIds, facts.pageApp, facts.botAliases) === undefined }
    }
    if (!input.app?.ui || appToolCallRefusal(tool) !== undefined || pageOnlyRefusal(input.app, tool, false) !== undefined) return { can: false }
    // The arguments the scope pins are left to the token, as the page's own client does.
    const pinned = toolScope[tool] ?? {}
    const free = Object.fromEntries(Object.entries(args).filter(([key]) => !(key in pinned)))
    return { can: !("refusal" in scopeLinkCall({ toolScope, claims }, { appId: input.appId, tool, args: free }, deps)) }
  })
}
