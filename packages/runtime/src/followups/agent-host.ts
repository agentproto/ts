/**
 * The real `FollowupHost`: wakes an agent BY IDENTITY (its label).
 *
 *  1. A live session carrying the label gets the notice as a prompt (queued
 *     for its next turn, never an interrupt).
 *  2. Otherwise the configured launcher starts a fresh one, with the notice
 *     in the prompt it is given:
 *       - `mcp_imported_call`: the same shape as the cron action of that
 *         name, `{ alias, toolName, args }`, with `label` and `prompt`
 *         merged into `args`;
 *       - `command`: an executable run without a shell; it receives
 *         `{ "label", "prompt" }` as JSON on stdin and the label in
 *         `AGENTPROTO_FOLLOWUP_LABEL`.
 *  3. No live session and no launcher: delivery throws. The notice stays
 *     queued (retried by the scheduler), and once the attempts run out the
 *     record shows `undelivered`. Never a silent failure.
 *
 * The content (the answer, or "no answer") is always IN the prompt, never a
 * path the agent has to read.
 */

import { execFile } from "node:child_process"

import type { SessionDescriptor } from "../sessions.js"
import { createSessionMessage, type SessionMessage } from "../session-message.js"
import { resolveWakeTarget } from "../approvals/wake.js"
import { renderDueNoticeText, type DueNotice, type FollowupHost, type FollowupSessionTarget } from "./host.js"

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

export function createAgentWakeHost(opts: AgentWakeHostOptions): FollowupHost {
  const { registry, launcher } = opts
  const runCommand = opts.runCommand ?? execCommand

  return {
    async ensureAgentSession(agentId): Promise<FollowupSessionTarget | undefined> {
      const live = resolveWakeTarget(registry, { agent: agentId })
      if (live) return { sessionId: live.id }
      return launcher ? { launch: true } : undefined
    },

    async deliverDueNotice(notice: DueNotice, session): Promise<void> {
      const prompt = renderDueNoticeText(notice)
      const owner = notice.owner
      if (!owner) return // operator-owned: nobody to wake
      if (session?.sessionId) {
        const provenance = `followup:${notice.items.map(i => i.followup.id).join(",")}`.slice(0, 200)
        await registry.sendMessage(
          createSessionMessage({
            to: session.sessionId,
            from: { relation: "system" },
            text: prompt,
            kind: "notice",
            urgency: "next-turn",
          }),
          { source: provenance, origin: provenance },
        )
        return
      }
      if (!launcher) {
        throw new Error(`no live session carries the label "${owner}" and no followups.launcher is configured: the notice stays queued`)
      }
      if (launcher.type === "mcp_imported_call") {
        if (!opts.callImportedTool) throw new Error("followups.launcher is mcp_imported_call but this daemon has no imported-tool proxy")
        await opts.callImportedTool(launcher.alias, launcher.toolName, { ...(launcher.args ?? {}), label: owner, prompt })
        return
      }
      await runCommand(
        launcher.command,
        launcher.args ?? [],
        JSON.stringify({ label: owner, prompt }),
        { AGENTPROTO_FOLLOWUP_LABEL: owner },
        launcher.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      )
    },
  }
}
