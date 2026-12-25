/**
 * The harness's own permission prompt (an `agent-prompt` event of a session). The daemon can answer it only when the
 * session HOLDS its permission requests (`permissionHold`): otherwise the ACP client answers by itself before the daemon
 * looks, so a rule cannot apply and the daemon says so instead of pretending. On a held prompt a rule `allow` approves it,
 * a `deny` (a rule, or a `deny` of hooks.json) refuses it, an `ask` keeps the prompt held and opens the request that goes
 * with it (`harness-requests/`), and remembers who the rule named, so a delegate cannot answer for the owner. The translation into each harness is not enforced yet.
 * A rule that names its harness target allows, asks (reserved for the rule's responders) or refuses it. A tool the daemon serves for the session (`daemon-served.ts`) whose own rule is written is asked once, by the daemon, at the call. An error never approves: the prompt stays held.
 */

import { harnessTarget, nativeTarget } from "../../permissions/target-id.js"
import { payloadSha256 } from "../canonical.js"
import { buildRefusal } from "./refusal.js"
import { forgetRuledPermission, markRuledPermission } from "./ruled-permissions.js"
import type { CallGate } from "./gate.js"
import type { GateAssessment, GateDecision } from "./types.js"
import { awaitHookGate } from "./hook-gate.js"
import { installedHarnessRequests } from "../harness-requests/installed.js"
import { daemonToolOf, installedDaemonMounts } from "./daemon-served.js"
import { isAnswerTool } from "./exempt.js"
import { nativeApprovalMode, needsNativeApproval } from "../native-approval/index.js"
import { onlyAllowOnce } from "./option-effect.js"
import { readingText } from "../reading-text.js"
import { installedRefusalReminder } from "../refusal-reminder/installed.js"

export interface HarnessPrompt {
  sessionId: string
  harness: string | undefined
  toolName: string | undefined
  toolCallId: string | undefined
  /**
   * `toolName` is the tool's own name, resolved from the harness (never a displayed title). `false`: only the title is
   * known (another harness, an announcement missing or ambiguous). A name that is named can still make a rule `ask` or
   * refuse, as before; it never gives a right: no `allow` is applied, no approval is used up, no daemon tool is answered
   * for. Required: a caller that forgets it does not compile, so a title is never given a right by omission.
   */
  nameProved: boolean
  /** The call is an OpenCode `execute`, judged as a `webfetch`: its card says the address is not known. */
  viaExecute?: boolean | undefined
  /** The shell command line, when the tool runs one. */
  command: string | undefined
  /** The exact input of the call. Only its digest is kept: it binds an exception to this content, whatever the tool. */
  rawInput: unknown
  /** The options the harness offered with the prompt. */
  options?: ReadonlyArray<{ optionId: string; kind?: string }>
  /** The session holds its permission requests: only then can the daemon answer before the harness does. */
  held: boolean
  /** The `deny` rule of hooks.json that matched this prompt, if one did. */
  hookDeny: string | undefined
  /** The id of the hooks.json rule that matched this prompt, if one did (a `hold`, a `gate`, a `deny`): a rule someone wrote keeps its question. */
  hookRule?: string | undefined
  /** A `gate` action of hooks.json runs a command for this prompt: nothing is granted before its outcome is known, and a failure refuses. */
  hookGate?: boolean
}

const EXECUTE_FETCH_AS = "webfetch"

/**
 * The name a held prompt is judged under: the tool's own name when the harness proved it (`resolvedToolName`); else the name the request
 * itself declares (`declaredToolName`, OpenCode's `toolCall.name`), not proved; else only the title (`toolName`, not proved). A name that is
 * not proved can make a rule `ask` or refuse, never give a right. The declared name comes before the title because a title is whatever the
 * harness shows a person (OpenCode's `shell` is titled with its command), so a rule written for the tool would otherwise never see the call.
 * An OpenCode `execute` is judged as `webfetch` (`viaExecute`): its fetch follows `webfetch` (measured on 2.6.7: the request arrives named `execute`,
 * its input is the program, the address is inside it), so a rule on `webfetch` must still ask or refuse it. It is never read as a shell call.
 */
export function promptName(evt: { toolName?: string | undefined; resolvedToolName?: string | undefined; declaredToolName?: string | undefined }): { toolName: string | undefined; nameProved: boolean; viaExecute?: true } {
  if (evt.resolvedToolName !== undefined && evt.resolvedToolName !== "") return { toolName: evt.resolvedToolName, nameProved: true }
  if (evt.declaredToolName === "execute") return { toolName: EXECUTE_FETCH_AS, nameProved: false, viaExecute: true }
  if (evt.declaredToolName !== undefined && evt.declaredToolName !== "") return { toolName: evt.declaredToolName, nameProved: false }
  return { toolName: evt.toolName, nameProved: false }
}

export interface HarnessIo {
  /** The prompt is parked, waiting for an answer. */
  parked: () => boolean
  park: () => void
  answer: (decision: "approve" | "deny", feedback?: string, optionId?: string) => void | Promise<unknown>
  say: (line: string) => void
}

/** The lines already written for a session and a rule: once is enough. */
const told = new Set<string>()
const MAX_TOLD = 2000

export async function gateHarnessPrompt(gate: CallGate | undefined, p: HarnessPrompt, io: HarnessIo): Promise<void> {
  if (p.toolName === undefined || p.toolCallId === undefined) return
  const target = harnessTarget(p.harness ?? "unknown", p.toolName)
  const payload = { harness: p.harness ?? "unknown", tool: p.toolName, ...(p.command !== undefined ? { command: p.command } : {}), inputSha256: payloadSha256(p.rawInput ?? null) }
  const input = p.rawInput !== null && typeof p.rawInput === "object" && !Array.isArray(p.rawInput) ? (p.rawInput as Record<string, unknown>) : undefined
  const callOf = () => ({
    site: "harness" as const, target, sessionId: p.sessionId, payload, pathWithoutRule: true as const,
    ...(p.command !== undefined ? { matchString: p.command, shell: true as const } : {}),
    // An `execute` fetch: its input is the program, not the fetch; the address is unknown, so a rule on a field of it is read as doubtful (a question, never a refusal).
    ...(p.viaExecute ? { inputUnknown: true as const } : input !== undefined ? { input } : {}),
    ...(p.hookDeny !== undefined ? { hookDeny: { rule: p.hookDeny } } : {}),
    // A notice shows what the harness passed to the tool; without it, two calls cannot be told apart.
    ...(p.rawInput !== undefined && p.rawInput !== null ? { shown: p.rawInput } : { incomparable: true as const }),
  })
  // A held prompt is marked before anything is awaited: a delegate that answers fast cannot get in before the rules are known.
  if (p.held) markRuledPermission(p.toolCallId, { state: "checking" })
  // The caller parks a held prompt in the same tick; answer after that, never before.
  await Promise.resolve()
  try {
    if (!p.held) {
      // The ACP client has already answered this prompt on its own: nothing is held, so nothing can be refused or approved here.
      // Say so only when a rule would have mattered (a `deny` or an `ask`), once for the session and the rule.
      const looked = gate === undefined ? undefined : await gate.check({ ...callOf(), peek: true })
      const noticed = looked?.kind === "would-pass" && looked.verdict === "notify"
      const mattered = p.hookDeny !== undefined || looked?.kind === "refuse" || looked?.kind === "ask" || noticed
      const rule = p.hookDeny !== undefined ? `hooks.json:${p.hookDeny}` : looked?.kind === "refuse" ? (looked.refusal.rule ?? looked.refusal.code) : looked?.kind === "ask" ? (looked.open.facts.policyRuleId ?? "approvals.rules") : noticed ? (looked.ruleIds[0] ?? "approvals.rules") : undefined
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
      const sent = await io.answer("deny", message)
      // The reason is given back to the agent only when the "no" really reached the harness.
      // An `execute` fetch gives no reminder: the model asked for a program, not for the address the rule refused.
      if ((sent as { ok?: boolean } | undefined)?.ok !== false && p.viaExecute !== true) {
        installedRefusalReminder()?.note({ sessionId: p.sessionId, harness: p.harness, toolCallId: p.toolCallId!, tool: p.toolName, reason: message, cause: "refused-by-rule" })
      }
    }
    if (gate === undefined) {
      forgetRuledPermission(p.toolCallId)
      if (p.hookDeny !== undefined) await refuse(buildRefusal({ code: "hook_denied", target, rule: `hooks.json:${p.hookDeny}`, final: false, exception: [{ who: "owner" }] }).message)
      return
    }
    // A tool the daemon serves is looked at like any other here: its rules name `harness:<harness>/mcp__agentproto__<tool>`, a target of its
    // own, and the daemon's site then decides for `daemon:`/native target. An exception granted for one consumes nothing for the other.
    // One way to apply a reading of the rules, used for the only reading of a prompt, or for the second of a prompt whose hooks.json `gate` command ran:
    // what it says about who may answer is marked, and every exit that says "stays held" leaves a mark.
    // Only a prompt still registered can be answered or reserved: one already answered is left alone, and nothing is consumed for it.
    const holdUnknown = (why: string): void => {
      markRuledPermission(p.toolCallId!, { state: "unknown" })
      io.say(`[permission] ${why}; the request stays held`)
    }
    const apply = async (d: GateDecision | GateAssessment, sameException?: { id: string | undefined }): Promise<void> => {
      // A tool the daemon serves, with its own rule written, is asked once by the daemon: the harness's question is answered here when
      // it is only the fallback of `"*"` (or no rule) that asks about the harness target. A rule that names that target keeps its effect.
      if ((d.kind === "path" || (d.kind === "ask" && d.fromDefaults === true)) && io.parked() && p.hookRule === undefined && await answerForDaemon()) {
        forgetRuledPermission(p.toolCallId!)
        return
      }
      if (d.kind === "ask" && io.parked() && d.open.facts.reading !== undefined) io.say(`[permission] a rule asked about the command read as ${readingText(d.open.facts.reading)}`)
      if (d.kind === "ask" && io.parked()) {
        // An `ask` that names nobody is for the owner alone.
        markRuledPermission(p.toolCallId!, d.open.facts.responders !== undefined
          ? { state: "ruled", responders: d.open.facts.responders, target, ...(d.open.facts.policyRuleId !== undefined ? { rule: d.open.facts.policyRuleId } : {}) }
          : { state: "unknown" })
        // The request of the same prompt: two doors to one answer (`harness-requests/requests.ts`).
        installedHarnessRequests()?.open({
          sessionId: p.sessionId, permissionId: p.toolCallId!, harness: p.harness ?? "unknown", toolName: p.toolName!, payload, ...(p.viaExecute ? { viaExecute: true } : {}),
          ...(input !== undefined ? { input } : {}), open: d.open, options: p.options ?? [], parked: io.parked, say: io.say, again: () => gateHarnessPrompt(gate, p, io),
          transmit: async a => {
            const r = await io.answer(a.decision, undefined, a.optionId)
            const res = r as { ok?: boolean; error?: string } | undefined
            return res?.ok === false ? { ok: false, error: res.error ?? "not_delivered" } : { ok: true }
          },
        })
      } else if (d.kind === "would-pass" && d.verdict === "notify" && io.parked()) {
        // Not let through by the rule, so no notice is written: only the owner answers it, who then sees the call.
        markRuledPermission(p.toolCallId!, { state: "unknown" })
      } else {
        forgetRuledPermission(p.toolCallId!)
      }
      if (d.kind === "refuse") return await refuse(d.refusal.message)
      if ((d.kind === "approved" || d.kind === "pass" || d.kind === "would-pass") && !p.nameProved) {
        // Named by a title only: a right is not given for it. The request keeps the path it had.
        if (io.parked()) io.say(`[permission] a rule gives a right for ${p.toolName}, but the tool's name could not be proved: the request stays held`)
        return
      }
      if (d.kind === "approved") {
        if (!io.parked()) return
        if (sameException !== undefined && sameException.id !== d.id) return holdUnknown("the exception that applies is not the one the first reading found")
        // The yes must be the plain "allow once": without that option nothing is used up, the exception stays for a prompt that offers it.
        if (onlyAllowOnce(p.options ?? []) === undefined) return holdUnknown("the harness offers no plain \"allow once\" option, so the exception was not used")
        // The exception is used once, here, and the prompt it was for is answered right after.
        try {
          gate.consume(d.id, p.sessionId, payload)
        } catch (err) {
          return holdUnknown(`the approval could not be used (${err instanceof Error ? err.message : String(err)})`)
        }
        await approveOnce()
        return
      }
      if (d.kind === "would-pass" || (d.kind === "pass" && io.parked() && !(await approveOnce()))) {
        if (io.parked()) io.say("[permission] a rule allows this call, but the harness offers no plain \"allow once\" option; the request stays held")
      }
    }
    // Yes for this call and nothing more: the plain "allow once" option, sent by its id. Without one, nothing is answered and the harness keeps asking.
    const approveOnce = async (): Promise<boolean> => {
      const once = onlyAllowOnce(p.options ?? [])
      if (once === undefined || !io.parked()) return false
      await io.answer("approve", undefined, once.optionId)
      return true
    }
    // A tool the daemon serves for this session and controls by a written rule is asked once, by the daemon, when it is called: the harness's own
    // question is answered yes for this call, and the call then goes through the daemon's door like any other. Anything less certain keeps both questions.
    const answerForDaemon = async (): Promise<boolean> => {
      if (!p.nameProved) return false
      const servers = installedDaemonMounts()?.(p.sessionId) ?? []
      const tool = daemonToolOf(p.harness, p.toolName!, servers)
      if (tool === undefined || isAnswerTool(tool) || gate === undefined) return false
      const seen = await gate.check({
        site: "daemon", target: nativeTarget(tool), payload: { tool, args: input ?? null }, declaredDefault: "auto", sessionId: p.sessionId, peek: true,
        ...(input !== undefined ? { input } : {}),
        ...(tool === "created_tool_call" ? { hardenOnly: true as const } : {}),
      })
      // A rule written and sealed names the daemon tool (`ask`, `deny`, or an `allow`): the daemon decides at the call. Nothing written: the harness's question stays.
      // A tool declared `approve` under enforcement is always asked by the daemon at the call, whatever is written.
      const declared = needsNativeApproval(tool) && nativeApprovalMode() === "enforce"
      const controlled = declared || (seen.source === "sealed" && (seen.kind === "ask" || seen.kind === "refuse" || (seen.kind === "would-pass" && seen.ruleIds.length > 0)))
      if (!controlled || !io.parked() || onlyAllowOnce(p.options ?? []) === undefined) return false
      io.say(`[permission] ${p.toolName} is served by the daemon: its own rules decide at the call, so the harness's question is answered`)
      return await approveOnce()
    }
    // A rule lets a call through only when this prompt can be answered for it: otherwise it is only read, and no notice says a call went through.
    const decide = (): Promise<GateDecision | GateAssessment> =>
      p.nameProved && io.parked() && onlyAllowOnce(p.options ?? []) !== undefined ? gate.check(callOf()) : gate.check({ ...callOf(), look: true })
    if (p.hookGate !== true || !io.parked()) return await apply(await decide())
    const first = await gate.check({ ...callOf(), look: true })
    // A prompt a hooks.json `gate` command settles stays marked `checking` from the start until the command is over, whatever the rules say: a delegate
    // is told to retry, and the owner alone can answer. The first reading only serves to refuse at once; any other answer waits for the command. A command
    // that fails (or says nothing) refuses, with nothing consumed; one that passes is followed by a second reading, the only one that counts.
    if (first.kind === "refuse") return await apply(first)
    if (!(await awaitHookGate(p.toolCallId))) return await refuse("a hooks.json gate refused this call: its command failed")
    if (!io.parked()) return
    await apply(await decide(), { id: first.kind === "approved" ? first.id : undefined })
  } catch (err) {
    // An error never approves. A held prompt whose rules could not be read is for the owner alone.
    if (p.held) markRuledPermission(p.toolCallId, { state: "unknown" })
    io.say(`[permission] the rules could not be checked (${err instanceof Error ? err.message : String(err)}); the request stays held`)
  }
}
