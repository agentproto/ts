/**
 * The native lines of one session, and the look that decides which of its permission requests the daemon's rules judge.
 * The lines are `ask` lines only (`harness-translate/`): they make the harness ask about what a rule speaks about, and
 * the look sends exactly those questions to the daemon, which decides with the same rules it reads at the call.
 */

import { opencodePermissionFamily } from "@agentproto/harness"
import { hookCallOf } from "../call-gate/hook-input.js"
import { hookRuleMayApply, loadHooksForRelease } from "../../config/hooks-config.js"
import { promptName } from "../call-gate/harness.js"
import { harnessTarget } from "../../permissions/target-id.js"
import { extractCommandArgs } from "../../tools/tool-call-record.js"
import { payloadSha256 } from "../canonical.js"
import type { CallGate } from "../call-gate/gate.js"
import { translateRules, type Translation } from "../harness-translate/index.js"
import type { RulesInput } from "../rules/types.js"
import type { NativeLinesReader } from "./installed.js"
import type { LaunchIdentity } from "./launch-identity.js"

export const NATIVE_HARNESS = "claude-code"
/** The harnesses whose permission lines the daemon writes: each adapter spells them its own way (`harness-translate/`). */
export const NATIVE_HARNESSES: readonly string[] = [NATIVE_HARNESS, "opencode"]

/** What the harness package carries in `_meta.claudeCode.options.settings`. */
export interface NativeLinesSettings { permissions: { ask: string[] } }

export interface RulesLookRequest { toolName?: string | undefined; declaredToolName?: string | undefined; toolCallId?: string | undefined; rawInput?: unknown }

export interface NativeLines {
  /** Absent when no written rule touches this agent: nothing is sent, the session starts exactly as before. */
  settings?: NativeLinesSettings
  translation: Translation
  /** True when a rule is kept for the daemon to judge when the harness asks (the fiche shows it), whether or not a line was written. */
  retained: boolean
  /** Said once at the start of the session when its lines are not what its rules say: the rules could not be read, or their seal is missing. */
  note?: string
  /** Which of the two it is, for what the session says of itself. */
  problem?: "unreadable" | "seal-missing"
}

const UNREADABLE: RulesInput = { sealed: { state: "unreadable", reason: "the rules could not be read at launch" }, unsealed: { state: "absent" } }

/** The lines for the session `sessionId`, from the rules and the chain of identities read now. */
export async function nativeLinesFor(reader: NativeLinesReader, sessionId: string, launch?: LaunchIdentity, harness: string = NATIVE_HARNESS): Promise<NativeLines> {
  const loaded = await reader.loadRules()
  const { agent, launchers } = reader.chainOf(sessionId, launch)
  const translation = translateRules({
    harness, agent, launchers,
    rules: loaded === "unreadable" ? UNREADABLE : loaded.input,
    ...(loaded !== "unreadable" && loaded.sealMissing ? { sealMissing: true } : {}),
  })
  const problem = loaded === "unreadable" ? "unreadable" as const : loaded.sealMissing ? "seal-missing" as const : undefined
  const note = loaded === "unreadable" ? "the rules could not be read" : loaded.sealMissing ? "the seal of the rules is missing" : undefined
  return {
    translation,
    retained: translation.retainByRules,
    ...(translation.entries.length > 0 ? { settings: { permissions: { ask: translation.entries.map(e => e.text) } } } : {}),
    ...(note !== undefined ? { note } : {}),
    ...(problem !== undefined ? { problem } : {}),
  }
}

/**
 * The look: true when a written rule speaks about the call (it is then held and judged by the rules at that moment), false when nothing
 * does (the request keeps the answer it always had). It never carries a verdict. An error is the caller's to treat: the request is held.
 */
export function rulesLookFor(gate: CallGate, sessionId: string, harness: string = NATIVE_HARNESS, reader?: NativeLinesReader): (req: RulesLookRequest) => Promise<boolean> {
  return async req => {
    // The name the held path judges under (`promptName`): the proved one, else the one the request declares. A name not proved is read here only to
    // say whether a rule speaks; the held path stays the only judge, and it can ask or refuse, never allow.
    const named = promptName({ resolvedToolName: req.toolName, declaredToolName: req.declaredToolName })
    const tool = named.toolName ?? ""
    // No name at all (or an empty one): the question may well be one of our lines, and a title never gives a right. It is held.
    if (named.toolName === undefined || named.toolName === "") return true
    // An `execute` fetch: its address is inside the program, so no rule can be read against it. It is held only when a rule, read now, speaks about `webfetch`
    // (by its name, a prefix that reaches it, or every tool), whatever its address; in doubt (rules unreadable, no reader), held.
    if (named.viaExecute === true) {
      if (reader === undefined) return true
      const now = await nativeLinesFor(reader, sessionId, undefined, harness)
      return now.problem !== undefined || now.translation.entries.some(e => (e.speaks ?? ["*"]).some(sp => speaksAbout(sp, tool)))
    }
    const { command } = extractCommandArgs(req.rawInput)
    const input = req.rawInput !== null && typeof req.rawInput === "object" && !Array.isArray(req.rawInput) ? (req.rawInput as Record<string, unknown>) : undefined
    const seen = await gate.check({
      site: "harness", target: harnessTarget(harness, tool), sessionId, pathWithoutRule: true, peek: true,
      payload: { harness, tool, ...(command !== undefined ? { command } : {}), inputSha256: payloadSha256(req.rawInput ?? null) },
      ...(command !== undefined ? { matchString: command, shell: true as const } : {}),
      ...(input !== undefined ? { input } : {}),
    })
    return seen.kind !== "path"
  }
}

/**
 * The release, for a session an operator holds entirely (`permissionHold`): a request is freed only when no rule speaks about it (the look above says
 * false) AND its tool is one of the keys whose question our own line raised and nothing else would have (`releasable`, read on the adapter's report
 * when the request comes, not before). A name not proved is judged as the look judges it; no name, an `execute`, a report not there yet, or a look that
 * fails: held. The handler then answers as it would without the hold, and the request leaves no card.
 */
export function releaseFor(
  gate: CallGate,
  sessionId: string,
  harness: string,
  reader: NativeLinesReader,
  releasable: () => readonly string[] | undefined,
  sessionCwd: () => string | undefined,
): (req: RulesLookRequest) => Promise<boolean> {
  const look = rulesLookFor(gate, sessionId, harness, reader)
  return async req => {
    const keys = releasable()
    if (keys === undefined || keys.length === 0) return false
    const named = promptName({ resolvedToolName: req.toolName, declaredToolName: req.declaredToolName })
    if (named.toolName === undefined || named.toolName === "" || named.viaExecute === true) return false
    // The family OpenCode answers as one permission: the table the written lines are read with (`apply_patch` belongs to `write`/`edit`).
    const family = opencodePermissionFamily(named.toolName)
    if (!keys.some(k => family.includes(k))) return false
    // A rule of the session's hooks.json that may apply to the call (one only a sure mismatch leaves out), whatever its action, keeps the question: the held path applies it (a `deny`, a `gate`,
    // a `hold`, an `approve`, a `log`...). The file is read now, in the session's own folder, with the same call the agent-prompt seam reads. A folder not
    // known, or a file that is there and cannot be read, holds.
    const cwd = sessionCwd()
    if (cwd === undefined || cwd === "") return false
    const hooks = loadHooksForRelease(cwd)
    if (hooks.state === "unreadable") return false
    if (hooks.state === "rules") {
      const call = hookCallOf({ resolvedToolName: req.toolName, declaredToolName: req.declaredToolName, rawInput: req.rawInput })
      if (hookRuleMayApply(hooks.rules, call.input, call.declared, opencodePermissionFamily)) return false
    }
    return !(await look(req))
  }
}

/** A tool pattern a rule speaks with (`*`, a name, a `prefix*`) reaches this tool. */
const speaksAbout = (pattern: string, tool: string): boolean => pattern === "*" || pattern === tool || (pattern.endsWith("*") && tool.startsWith(pattern.slice(0, -1)))
