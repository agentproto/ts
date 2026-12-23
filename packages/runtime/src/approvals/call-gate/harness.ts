/**
 * The harness's own permission prompt (an `agent-prompt` event of a session). The daemon can answer it only when the
 * session HOLDS its permission requests (`permissionHold`): otherwise the ACP client answers by itself before the daemon
 * looks, so a rule cannot apply and the daemon says so instead of pretending. On a held prompt a rule `allow` approves it,
 * a `deny` (a rule, or a `deny` of hooks.json) refuses it, an `ask` keeps the wait it already has (the full card and the
 * translation into each harness are not enforced yet) and remembers who the rule named, so a delegate cannot answer for the owner.
 * A tool the daemon serves itself (`mcp__agentproto__*`) is treated like any other here: a rule that names its harness target allows, asks (reserved for the rule's responders) or refuses it, and the daemon's own site then decides for its own target. An error never approves: the prompt stays held.
 */

import { harnessTarget } from "../../permissions/target-id.js"
import { payloadSha256 } from "../canonical.js"
import { buildRefusal } from "./refusal.js"
import { forgetRuledPermission, markRuledPermission } from "./ruled-permissions.js"
import type { CallGate } from "./gate.js"
import { awaitHookGate } from "./hook-gate.js"

export interface HarnessPrompt {
  sessionId: string
  harness: string | undefined
  toolName: string | undefined
  toolCallId: string | undefined
  /** The shell command line, when the tool runs one. */
  command: string | undefined
  /** The exact input of the call. Only its digest is kept: it binds an exception to this content, whatever the tool. */
  rawInput: unknown
  /** The session holds its permission requests: only then can the daemon answer before the harness does. */
  held: boolean
  /** The `deny` rule of hooks.json that matched this prompt, if one did. */
  hookDeny: string | undefined
  /** A `gate` action of hooks.json runs a command for this prompt: nothing is granted before its outcome is known, and a failure refuses. */
  hookGate?: boolean
}

export interface HarnessIo {
  /** The prompt is parked, waiting for an answer. */
  parked: () => boolean
  park: () => void
  answer: (decision: "approve" | "deny", feedback?: string) => void | Promise<unknown>
  say: (line: string) => void
}

/** `mcp__agentproto__<tool>`: the daemon's own tool as the harness names it. The name is structured, never a title. */
export const isDaemonServedTool = (name: string): boolean => name.startsWith("mcp__agentproto__")

/** The lines already written for a session and a rule: once is enough. */
const told = new Set<string>()
const MAX_TOLD = 2000

export async function gateHarnessPrompt(gate: CallGate | undefined, p: HarnessPrompt, io: HarnessIo): Promise<void> {
  if (p.toolName === undefined || p.toolCallId === undefined) return
  const target = harnessTarget(p.harness ?? "unknown", p.toolName)
  const payload = { harness: p.harness ?? "unknown", tool: p.toolName, ...(p.command !== undefined ? { command: p.command } : {}), inputSha256: payloadSha256(p.rawInput ?? null) }
  const input = p.rawInput !== null && typeof p.rawInput === "object" && !Array.isArray(p.rawInput) ? (p.rawInput as Record<string, unknown>) : undefined
  const callOf = (peek: boolean) => ({
    site: "harness" as const, target, sessionId: p.sessionId, payload, pathWithoutRule: true as const,
    ...(p.command !== undefined ? { matchString: p.command, shell: true as const } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(p.hookDeny !== undefined ? { hookDeny: { rule: p.hookDeny } } : {}),
    ...(peek ? { peek: true as const } : {}),
  })
  // A held prompt is marked before anything is awaited: a delegate that answers fast cannot get in before the rules are known.
  if (p.held) markRuledPermission(p.toolCallId, { state: "checking" })
  // The caller parks a held prompt in the same tick; answer after that, never before.
  await Promise.resolve()
  try {
    if (!p.held) {
      // The ACP client has already answered this prompt on its own: nothing is held, so nothing can be refused or approved here.
      // Say so only when a rule would have mattered (a `deny` or an `ask`), once for the session and the rule.
      const looked = gate === undefined ? undefined : await gate.check(callOf(true))
      const mattered = p.hookDeny !== undefined || looked?.kind === "refuse" || looked?.kind === "ask"
      const rule = p.hookDeny !== undefined ? `hooks.json:${p.hookDeny}` : looked?.kind === "refuse" ? (looked.refusal.rule ?? looked.refusal.code) : looked?.kind === "ask" ? (looked.open.facts.policyRuleId ?? "approvals.rules") : undefined
      const key = `${p.sessionId}|${rule}`
      if (mattered && !told.has(key)) {
        if (told.size >= MAX_TOLD) told.clear()
        told.add(key)
        io.say(`[permission] rule ${rule} could not apply to ${p.toolName}: this session does not hold its permission requests, so the harness answered it (not enforced yet)`)
      }
      return
    }
    const refuse = async (message: string): Promise<void> => {
      // A held session registers its prompts, so there is nothing to park here; one already answered (another route, while the rules were read) is left alone.
      if (!io.parked()) return
      io.say(`[permission] refused: ${message}`)
      await io.answer("deny", message)
    }
    if (gate === undefined) {
      forgetRuledPermission(p.toolCallId)
      if (p.hookDeny !== undefined) await refuse(buildRefusal({ code: "hook_denied", target, rule: `hooks.json:${p.hookDeny}`, final: false, exception: [{ who: "owner" }] }).message)
      return
    }
    // A tool the daemon serves is looked at like any other here: its rules name `harness:<harness>/mcp__agentproto__<tool>`, a target of its
    // own, and the daemon's site then decides for `daemon:`/native target. An exception granted for one consumes nothing for the other.
    const g = await gate.check(callOf(false))
    // Only a prompt still registered can be answered or reserved: one already answered is left alone, and nothing is consumed for it.
    if (g.kind === "ask" && io.parked() && g.open.facts.responders !== undefined) {
      markRuledPermission(p.toolCallId, { state: "ruled", responders: g.open.facts.responders, target, ...(g.open.facts.policyRuleId !== undefined ? { rule: g.open.facts.policyRuleId } : {}) })
    } else {
      forgetRuledPermission(p.toolCallId)
    }
    if (g.kind === "refuse") return await refuse(g.refusal.message)
    // A rule that grants does not outrun the command of a hooks.json `gate`: a command that fails refuses, whatever the rule says.
    if ((g.kind === "approved" || g.kind === "pass") && p.hookGate === true && io.parked()) {
      if (!(await awaitHookGate(p.toolCallId))) return await refuse("a hooks.json gate refused this call: its command failed")
      // The wait can be long: the prompt may have been answered, and the rules may have changed, in the meantime. Nothing is granted on a stale answer.
      const again = io.parked() ? await gate.check(callOf(false)) : undefined
      if (again === undefined || again.kind !== g.kind || (again.kind === "approved" && g.kind === "approved" && again.id !== g.id)) {
        if (again !== undefined) io.say("[permission] the rules changed while a hooks.json gate ran: the request stays held")
        return
      }
    }
    if (g.kind === "approved") {
      if (!io.parked()) return
      // The exception is used once, here, and the prompt it was for is answered right after.
      try {
        gate.consume(g.id, p.sessionId, payload)
      } catch (err) {
        io.say(`[permission] the approval could not be used (${err instanceof Error ? err.message : String(err)}); the request stays held`)
        return
      }
      if (io.parked()) await io.answer("approve")
      return
    }
    if (g.kind === "pass" && io.parked()) await io.answer("approve")
  } catch (err) {
    // An error never approves. A held prompt whose rules could not be read is for the owner alone.
    if (p.held) markRuledPermission(p.toolCallId, { state: "unknown" })
    io.say(`[permission] the rules could not be checked (${err instanceof Error ? err.message : String(err)}); the request stays held`)
  }
}
