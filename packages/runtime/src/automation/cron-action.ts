/**
 * Cron action vocabulary and create-time validation, split out of
 * `cron-scheduler.ts` with no behaviour change:
 *
 * - {@link CronAction} — the action union a job may hold (command / agent /
 *   prompt-session / tool);
 * - {@link CronNotify} and its guard;
 * - {@link normalizeCronAction} (the `agent:<label>` spelling, exactly one
 *   prompt-session target);
 * - {@link isSelfSchedulingTool} / {@link assertCronActionAllowed} (a job may
 *   not schedule cron jobs or mint tools/agents);
 * - {@link assertCronAdapterResolvable} (refuse at create time a job whose
 *   host adapter would only fail at fire time).
 *
 * `cron-scheduler.ts` re-exports every public name below, so existing import
 * paths keep working.
 */

import type { AgentAdapterLister, AgentAdapterResolver } from "../http/http-adapter-types.js"
import { authProfileAsHarnessHint, type AuthProfileLookup } from "../harness-slug-hint.js"
import type { DetachedAgentStartInput } from "../spawn/agent-start-schema.js"

/** How loudly a job's SUCCESS is heard by its followers. Absent means
 *  `always` (the pre-existing behaviour). `onFailure` downgrades a successful
 *  `kind:"command"` run to an fyi digest; a failing command still crashes and
 *  wakes. */
export type CronNotify = "always" | "onFailure"

export function isCronNotify(value: unknown): value is CronNotify {
  return value === "always" || value === "onFailure"
}

export function normalizeCronNotify(value: unknown): CronNotify | undefined {
  if (value === undefined || value === null) return undefined
  if (isCronNotify(value)) return value
  throw new Error(`cron notify must be "always" or "onFailure" (got ${JSON.stringify(value)})`)
}

export type CronAction =
  | {
      kind: "command"
      command: string
      args?: string[]
      cwd?: string
      timeoutMs?: number
    }
  | ({
      // Every `agent_start` field (minus `wait`) — one shared schema, see
      // agent-start-schema.ts. Fired by lowering to an `agent_start` call,
      // so a field added there works here with no extra code. Jobs persisted
      // before this carried only adapter/prompt/cwd/model/mode/
      // permissionHold/options, all still part of the shape.
      kind: "agent"
    } & DetachedAgentStartInput)
  | {
      kind: "prompt-session"
      /**
       * Id of the session to re-prompt. Mutually exclusive with `agent`.
       * A persisted job carrying a plain `sessionId` keeps working exactly
       * as before — the id is followed to its successor / revived in place,
       * as it always was.
       */
      sessionId?: string
      /**
       * Agent-label target: the job re-prompts whichever LIVE session
       * carries this label, resolved at FIRE time (never at create time), so
       * the job survives the target session being relaunched under a new id
       * (a restart / continue-fresh keeps the label, the id changes).
       * Mutually exclusive with `sessionId`.
       */
      agent?: string
      prompt: string
    }
  | {
      // Universal escape hatch: calls ANY daemon MCP tool by name, in-process
      // (see `dispatchTool` below). This is what powers AIP-41 routine
      // `target.tool` (+ the `agent`/`workflow` sugar, which lower to this
      // same kind before reaching the scheduler) — see
      // packages/routine/README.md "Runtime bridge" section.
      kind: "tool"
      /** Registered MCP tool name, e.g. "worktree_gc", "agent_start". */
      tool: string
      inputs?: Record<string, unknown>
    }

/**
 * True for a tool a `kind:"tool"` job must never dispatch: the cron verbs
 * themselves, plus the workspace-authoring verbs (`create_tool` /
 * `delete_tool`, and any `create_*` / `delete_*` authoring verb such as
 * `create_agent`). A job that creates/runs/deletes cron jobs is
 * self-scheduling — one tick can fan out into unbounded persisted jobs — and
 * an unattended job must never mint or remove tools/agents either, so both are
 * refused at create time AND at fire time (a hand-edited cron-jobs.json can't
 * sneak one in). New tools can only be created from a live, gated turn.
 */
export function isSelfSchedulingTool(tool: string): boolean {
  return (
    tool.startsWith("cron_") ||
    tool.startsWith("create_") ||
    tool.startsWith("delete_")
  )
}

/** Throws when `action` is one the scheduler refuses to hold. */
export function assertCronActionAllowed(action: CronAction): void {
  if (action.kind === "tool" && isSelfSchedulingTool(action.tool)) {
    throw new Error(
      `cron action kind "tool" cannot dispatch '${action.tool}': cron jobs may not schedule ` +
        "cron_* (self-scheduling) or create_*/delete_* authoring verbs (unattended tool/agent minting)",
    )
  }
}

/**
 * The CLI/MCP spelling of an agent-label target: `agent:<label>`. Accepted
 * wherever a `prompt-session` target is spelled, and normalized to the
 * action's `agent` field at create time.
 */
export const CRON_AGENT_TARGET_PREFIX = "agent:"

/**
 * Normalize a `prompt-session` action's target and validate it.
 *
 * - `sessionId: "agent:<label>"` becomes `{ agent: "<label>" }` (the
 *   CLI/MCP spelling of the same thing).
 * - Exactly ONE target must be given: a session id OR an agent label, never
 *   both and never neither.
 *
 * A plain `sessionId` job is returned unchanged (minus surrounding
 * whitespace) so persisted jobs keep working exactly as before.
 */
export function normalizeCronAction(action: CronAction): CronAction {
  if (action.kind !== "prompt-session") return action
  let sessionId = action.sessionId?.trim() || undefined
  let agent = action.agent?.trim() || undefined
  if (sessionId && sessionId.toLowerCase().startsWith(CRON_AGENT_TARGET_PREFIX)) {
    if (agent) {
      throw new Error(
        `cron prompt-session action names two targets: sessionId '${sessionId}' and agent label '${agent}' — give exactly one`,
      )
    }
    agent = sessionId.slice(CRON_AGENT_TARGET_PREFIX.length).trim() || undefined
    sessionId = undefined
  }
  if (sessionId && agent) {
    throw new Error(
      `cron prompt-session action names two targets: sessionId '${sessionId}' and agent label '${agent}' — give exactly one`,
    )
  }
  if (!sessionId && !agent) {
    throw new Error(
      "cron prompt-session action needs a target: a sessionId or an agent label (agent:<label>)",
    )
  }
  return {
    kind: "prompt-session",
    ...(sessionId ? { sessionId } : {}),
    ...(agent ? { agent } : {}),
    prompt: action.prompt,
  }
}

/**
 * The host adapter slug an agent-spawning action will resolve when it fires,
 * or undefined when there's nothing to check up front: no explicit
 * `adapter`/`harness` (a `presetId` supplies it), or a `sandbox` spawn (the
 * box resolves its own adapter). Covers both the native `kind:"agent"` shape
 * and `kind:"tool"` → `agent_start` (what a routine's `target.agent` lowers to).
 */
function hostAdapterSlugOf(action: CronAction): string | undefined {
  const fields: Record<string, unknown> | undefined =
    action.kind === "agent"
      ? action
      : action.kind === "tool" && action.tool === "agent_start"
        ? action.inputs
        : undefined
  if (!fields || fields.sandbox !== undefined) return undefined
  const slug = fields.harness ?? fields.adapter
  return typeof slug === "string" && slug.length > 0 ? slug : undefined
}

export interface CronAdapterCheckDeps {
  resolveAgentAdapter?: AgentAdapterResolver
  /** Auth-profile lookup by id — only used to word the error when the slug is a profile id. */
  getAuthProfile?: AuthProfileLookup
  /** Installed-adapter lister — only used to list valid slugs in the error. */
  listAgentAdapters?: AgentAdapterLister
}

/**
 * Throws when an agent-spawning `action` names a host adapter that doesn't
 * resolve — so a job that can only ever fail at fire time is refused at
 * create time instead. No-op when there's no resolver wired, no explicit
 * adapter, or the spawn is sandboxed. Never applied to jobs rehydrated from
 * disk: those keep loading and fail at fire time as before.
 */
export async function assertCronAdapterResolvable(
  action: CronAction,
  deps: CronAdapterCheckDeps,
): Promise<void> {
  const slug = hostAdapterSlugOf(action)
  if (!slug || !deps.resolveAgentAdapter) return
  // `resolveAgentAdapter` collapses failures to null by contract; guard a throw anyway.
  const resolved = await deps.resolveAgentAdapter(slug).catch(() => null)
  if (resolved) return

  let hint = await authProfileAsHarnessHint(slug, deps.getAuthProfile)
  if (!hint) {
    const installed = await deps.listAgentAdapters?.().catch(() => undefined)
    if (installed && installed.length > 0) {
      hint = `Installed harnesses: ${installed.map(a => a.slug).sort().join(", ")}.`
    } else {
      hint = `If it has never been installed, run \`agentproto install ${slug}\` first.`
    }
  }
  throw new Error(
    `cron action harness '${slug}' could not be resolved — refusing to create a job ` +
      `that would fail at fire time. ${hint}`,
  )
}
