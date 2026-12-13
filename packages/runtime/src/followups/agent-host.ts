/**
 * The real `FollowupHost`: wakes an agent BY IDENTITY, which is the
 *  operator-assigned label (`agentIdentityOf`), never the mutable `label` any
 *  session can pick for itself.
 *
 *  1. A live root session carrying that operator label gets the notice as a
 *     prompt (queued for its next turn, never an interrupt).
 *  2. Otherwise the configured launcher starts a fresh one. It is called with
 *     a neutral wake-up prompt that carries no content; the host then checks
 *     that a live session really carries the expected operator label and
 *     only THEN delivers the notice to it. A session that does not carry it
 *     never sees the notice. The launcher is called as:
 *       - `mcp_imported_call`: the same shape as the cron action of that
 *         name, `{ alias, toolName, args }`, with `label` and `prompt`
 *         merged into `args`;
 *       - `command`: an executable run without a shell; it receives
 *         `{ "label", "prompt" }` as JSON on stdin and the label in
 *         `AGENTPROTO_FOLLOWUP_LABEL`.
 *  3. No live session, no launcher, or a launched session that does not
 *     carry the identity: delivery throws. The notice stays
 *     queued (retried by the scheduler), and once the attempts run out the
 *     record shows `undelivered`. Never a silent failure.
 *
 * The content (the answer, or "no answer") is always IN the prompt, never a
 * path the agent has to read.
 */

import { execFile } from "node:child_process"

import type { SessionDescriptor } from "../sessions/types.js"
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import { agentIdentityOf } from "../agent-identity.js"
import { isRetired } from "../automation/session-retirement.js"
import { PermanentDeliveryError, renderDueNoticeText, type DueNotice, type FollowupHost, type FollowupSessionTarget } from "./host.js"

export type FollowupLauncher =
  | { type: "mcp_imported_call"; alias: string; toolName: string; args?: Record<string, unknown> }
  | { type: "command"; command: string; args?: string[]; timeoutMs?: number }

export interface AgentWakeRegistry {
  get(id: string): SessionDescriptor | undefined
  list(opts?: { includeArchived?: boolean }): SessionDescriptor[]
  sendMessage(msg: SessionMessage, opts?: { source?: string; origin?: string }): Promise<unknown>
}

export interface AgentWakeHostOptions {
  registry: AgentWakeRegistry
  launcher?: FollowupLauncher
  /** Calls an imported MCP tool (the daemon's proxy). Required for the
   *  `mcp_imported_call` launcher. */
  callImportedTool?: (alias: string, toolName: string, args: Record<string, unknown>) => Promise<unknown>
  /** Runs the `command` launcher. Defaults to `execFile` (no shell). */
  runCommand?: (command: string, args: string[], input: string, env: Record<string, string>, timeoutMs: number) => Promise<void>
  /** How long to wait, after the launcher returned, for a live session
   *  carrying the identity to appear in the registry. Default 10 s. */
  launchSettleMs?: number
  /** Poll step while waiting. Default 250 ms. */
  launchPollMs?: number
  /** A retry within this window of a launch that produced no identified
   *  session only re-checks the registry: it never starts another session.
   *  Default 5 minutes. */
  relaunchAfterMs?: number
}

const DEFAULT_COMMAND_TIMEOUT_MS = 60_000

function execCommand(command: string, args: string[], input: string, env: Record<string, string>, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, { timeout: timeoutMs, env: { ...process.env, ...env } }, err =>
      err ? reject(err) : resolve(),
    )
    child.stdin?.on("error", () => {})
    child.stdin?.end(input)
  })
}

/** The refusal text of an MCP tool result flagged `isError`, else `undefined`. */
function launcherRefusal(out: unknown): string | undefined {
  if (!out || typeof out !== "object" || (out as { isError?: unknown }).isError !== true) return undefined
  const content = (out as { content?: unknown }).content
  const text = Array.isArray(content)
    ? content
        .map(c => (c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string" ? (c as { text: string }).text : ""))
        .filter(Boolean)
        .join(" ")
    : ""
  return (text || "the launcher answered an error").replace(/\s+/g, " ").trim().slice(0, 300)
}

const isLive = (d: SessionDescriptor): boolean => !isRetired(d) && (d.status === "running" || d.status === "starting")

/** The newest live session whose AGENT IDENTITY is `agentId`. A session that
 *  merely carries an equal `label` does not count. */
function findLiveAgentSession(registry: AgentWakeRegistry, agentId: string): SessionDescriptor | undefined {
  return registry
    .list({ includeArchived: true })
    .filter(d => isLive(d) && agentIdentityOf(d) === agentId)
    .sort((a, b) => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.id.localeCompare(a.id))[0]
}

export function createAgentWakeHost(opts: AgentWakeHostOptions): FollowupHost {
  const { registry, launcher } = opts
  const runCommand = opts.runCommand ?? execCommand
  const settleMs = opts.launchSettleMs ?? 10_000
  const pollMs = opts.launchPollMs ?? 250
  const relaunchAfterMs = opts.relaunchAfterMs ?? 5 * 60_000
  /** Per identity: when the launcher last ran without an identified session
   *  showing up. A retry must not pile up sessions. */
  const lastLaunch = new Map<string, number>()

  const send = async (sessionId: string, notice: DueNotice): Promise<void> => {
    const provenance = `followup:${notice.items.map(i => i.followup.id).join(",")}`.slice(0, 200)
    await registry.sendMessage(
      createSessionMessage({
        to: sessionId,
        from: { relation: "system" },
        text: renderDueNoticeText(notice),
        kind: "notice",
        urgency: "next-turn",
      }),
      { source: provenance, origin: provenance },
    )
  }

  return {
    async ensureAgentSession(agentId): Promise<FollowupSessionTarget | undefined> {
      const live = findLiveAgentSession(registry, agentId)
      if (live) return { sessionId: live.id }
      return launcher ? { launch: true } : undefined
    },

    async deliverDueNotice(notice: DueNotice, session): Promise<void> {
      const owner = notice.owner
      if (!owner) return // operator-owned: nobody to wake
      if (session?.sessionId) {
        // Re-check at delivery: the session may have been relabelled or retired
        // since it was resolved.
        const target = registry.get(session.sessionId)
        if (!target || !isLive(target) || agentIdentityOf(target) !== owner) {
          throw new Error(`session ${session.sessionId} no longer carries the identity "${owner}"`)
        }
        await send(session.sessionId, notice)
        return
      }
      if (!launcher) {
        throw new Error(`no live session carries the identity "${owner}" and no followups.launcher is configured: the notice stays queued`)
      }
      const recent = lastLaunch.get(owner)
      if (recent === undefined || Date.now() - recent >= relaunchAfterMs) {
        const wakeUp = `Wake-up for agent "${owner}": you have follow-up notices. They arrive as the next message in this session.`
        lastLaunch.set(owner, Date.now())
        if (launcher.type === "mcp_imported_call") {
          if (!opts.callImportedTool) throw new Error("followups.launcher is mcp_imported_call but this daemon has no imported-tool proxy")
          const out = await opts.callImportedTool(launcher.alias, launcher.toolName, { ...(launcher.args ?? {}), label: owner, prompt: wakeUp })
          // An MCP tool reports its refusal in the result, not by throwing:
          // keep the launcher's own words, and do not wait for a session that
          // will never come.
          const refusal = launcherRefusal(out)
          if (refusal) {
            lastLaunch.delete(owner)
            throw new PermanentDeliveryError(`the launcher refused the identity "${owner}": ${refusal}`)
          }
        } else {
          await runCommand(
            launcher.command,
            launcher.args ?? [],
            JSON.stringify({ label: owner, prompt: wakeUp }),
            { AGENTPROTO_FOLLOWUP_LABEL: owner },
            launcher.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
          )
        }
      }
      // Deliver only to a session that really carries the identity.
      const deadline = Date.now() + settleMs
      for (;;) {
        const launched = findLiveAgentSession(registry, owner)
        if (launched) {
          lastLaunch.delete(owner)
          await send(launched.id, notice)
          return
        }
        if (Date.now() >= deadline) break
        await new Promise<void>(resolve => void setTimeout(resolve, pollMs))
      }
      throw new Error(`the launcher ran but no live session carries the identity "${owner}" (it needs an operator-assigned label on a root session): notice not delivered`)
    },
  }
}
