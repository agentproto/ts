/**
 * A DRAFT: what a gesture would do to the sealed rules, worked out by the daemon and shown before anything is written.
 *
 * It holds the block that would be sealed, the difference with the sealed one, and what the REAL gate says for an agent and a tool before and
 * after (`previewForAgent`, the gate the calls go through, fed with the candidate block through the same loader). It writes nothing: no seal,
 * no configuration, no request, no audit line. It is bound to the seal and the configuration copy it started from, so that whoever applies it
 * later can tell that the rules moved.
 *
 * Doubt closes: a configuration or a seal that cannot be read, a seal that vanished, a write left half done, or rules in the configuration that
 * nobody sealed make no draft.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"

import { payloadSha256 } from "../canonical.js"
import { readConfigStrict, snapshotOf } from "../call-gate/rules-read.js"
import { RULES_APPLY_MARKER, configCopyOf, copyHashOf } from "../rules-change/apply.js"
import { describeDiff, diffRules, shown, type RulesDiff } from "../rules-change/diff.js"
import { hashRulesBlock, type SealRead } from "../rules/seal.js"
import { loadRulesInput } from "../rules/source.js"
import { operatorOfAgentName, previewForAgent, type PreviewDecision } from "../rules/view.js"
import { parsePattern } from "../rules/pattern.js"
import { agentOfLayer, applyGesture, parseGesture, sameRules, type Gesture } from "./gesture.js"

/** What the before/after does not judge: the page sends no input and no command, so a rule that reads one is not evaluated. */
export const NOT_JUDGED = [
  "the input of a call and its command are not judged here: a rule that depends on a field of the input or on a pattern of the command is not evaluated",
  "launchers of a real session, refusals a session inherits, and approvals already given",
]

export type DraftRefusalCode =
  | "invalid_gesture" | "no_such_rule" | "invalid_rule" | "block_too_large"
  | "config_unreadable" | "seal_corrupt" | "seal_missing" | "write_unfinished" | "copy_unsealed" | "no_sealed_rules" | "no_change"

export interface DraftRefusal { ok: false; code: DraftRefusalCode; message: string }

export interface DraftAnswer {
  /** The words of this decision, without ids or values of a call. */
  words: string
  decision: PreviewDecision
}

export interface DraftPreview {
  agent: string
  target: string
  before: DraftAnswer
  after: DraftAnswer
  /** True when the answer for this agent and this tool is the same before and after. */
  unchanged: boolean
  /** Said in words: what changes, or why this rule changes nothing here. */
  because: string
}

export interface Draft {
  id: string
  /** Who asked: an opaque key the caller derives from what it holds (never a secret kept here). */
  owner: string
  createdAt: number
  expiresAt: number
  gesture: Gesture
  /** The block that would be sealed, and its hash. */
  block: unknown
  hash: string
  /** The hash of the sealed block it starts from (never `none`: a draft is made on sealed rules only), and the hash of the block of the configuration it would replace (`none` when the configuration holds none). */
  baseHash: string
  copyHash: string
  /** What identifies this exact change: the block, and the two copies it replaces. */
  changeHash: string
  diff: RulesDiff
  diffText: string
  /** What the configuration holds that the seal does not and that the change would overwrite; absent when the copy is the seal. */
  copyDiff?: RulesDiff
  /** Absent when no agent and no tool could be told from the gesture (a wide layer and a pattern that names no one tool): the page asks for them. */
  preview?: DraftPreview
  notJudged: readonly string[]
}

export interface DraftDeps {
  stateDir: string
  configPath: string
}

const refusal = (code: DraftRefusalCode, message: string): DraftRefusal => ({ ok: false, code, message })

/** The configuration as it would be once the candidate is both sealed and written to its copy. */
function configWith(config: object, block: unknown): object {
  const approvals: unknown = Object.hasOwn(config, "approvals") ? (config as { approvals?: unknown }).approvals : undefined
  const rest = typeof approvals === "object" && approvals !== null && !Array.isArray(approvals) ? approvals : {}
  return { ...config, approvals: { ...rest, rules: block } }
}

export function describeDecision(d: PreviewDecision): string {
  if (d.kind === "pass") return `lets the call through${d.notice ? " and writes a notice" : ""}${d.ruleIds.length > 0 ? ` (by ${d.ruleIds.map(shown).join(", ")})` : ""}`
  if (d.kind === "refuse") return `refuses it (${shown(d.code)}${d.rule !== undefined ? `, by ${shown(d.rule)}` : ""})`
  if (d.kind === "ask") return `asks ${d.responders.length > 0 ? d.responders.map(shown).join(", ") : "the owner"}${d.rule !== undefined ? ` (by ${shown(d.rule)})` : d.fromDefaults ? " (by the defaults)" : ""}`
  return "goes by its own path"
}

/** What the answer is, without which rule gave it: a call let through by another rule is still let through. */
const answerOf = (d: PreviewDecision): string =>
  d.kind === "pass" ? (d.notice ? "notify" : "pass")
  : d.kind === "refuse" ? JSON.stringify(["refuse", d.code, d.final, d.exception])
  : d.kind === "ask" ? JSON.stringify(["ask", d.responders])
  : "path"

const sameDecision = (a: PreviewDecision, b: PreviewDecision): boolean => answerOf(a) === answerOf(b)

/** The rule that decided, when the decision names one. */
const deciderOf = (d: PreviewDecision): string | undefined =>
  d.kind === "pass" ? d.ruleIds[0] : d.kind === "refuse" ? (d.rule ?? d.ruleIds[0]) : d.kind === "ask" ? d.rule : undefined

/**
 * The agent and the tool to look at: the ones the page named, else the agent of an agent layer and a pattern that names one tool exactly.
 * Undefined when neither the gesture nor the layer say (a rule for every agent, or a pattern that covers many tools).
 */
function subjectOf(g: Gesture): { agent: string; target: string } | undefined {
  const agent = g.preview?.agent !== undefined ? operatorOfAgentName(g.preview.agent) : agentOfLayer(g.layer)
  let target = g.preview?.target
  if (target === undefined) {
    try {
      const p = parsePattern(g.target)
      if (p.understood && p.toolKind === "exact" && p.field === undefined && p.glob === undefined) target = p.toolValue
    } catch {
      // not a pattern the reader knows: the block is refused with its own reason
    }
  }
  return agent !== undefined && target !== undefined ? { agent, target } : undefined
}

/**
 * Builds the draft for a gesture, reading the rules now. It changes nothing on disk.
 * `now` and `newId` are the caller's (the store gives the id and the expiry).
 */
export async function buildDraft(deps: DraftDeps, rawGesture: unknown, meta: { id: string; owner: string; now: number; ttlMs: number }): Promise<{ ok: true; draft: Draft } | DraftRefusal> {
  const parsed = parseGesture(rawGesture)
  if (!parsed.ok) return parsed
  const gesture = parsed.gesture

  const config = await readConfigStrict(deps.configPath)
  if (config === "unreadable") return refusal("config_unreadable", "the configuration cannot be read: nothing is prepared on rules that cannot be read")
  const snapshot = snapshotOf(config, deps.stateDir)
  if (snapshot.seal.kind === "corrupt") return refusal("seal_corrupt", "the sealed rules cannot be read: the owner must look at them first")
  if (snapshot.loaded === "unreadable" || snapshot.loaded.sealMissing) return refusal("seal_missing", "the rules seal is gone while the journal keeps the trace of sealed rules: nothing is prepared on it")
  if (existsSync(join(deps.stateDir, RULES_APPLY_MARKER))) return refusal("write_unfinished", "a rules write was left half done: it finishes at the next call, then ask again")

  const copy = configCopyOf(config)
  const copyHash = copyHashOf(copy)
  if (copyHash === "unreadable") return refusal("config_unreadable", "the rules in the configuration cannot be read")
  // Rules written in the configuration and never sealed would be sealed by this change; the page does not carry that over silently.
  if (snapshot.seal.kind === "absent" && copy.state === "block") return refusal("copy_unsealed", "the configuration holds rules nobody sealed: they are looked at and sealed by a proposal, not by a gesture")

  if (snapshot.seal.kind !== "ok") {
    // Nothing sealed: the gate resolves nothing and every call follows its present path. The first seal, even of one rule, gives every call that no rule names the
    // implicit `ask`, so it changes the answer for all of them and the preview of one tool would not say so. A first set of rules is decided whole, by a proposal.
    return refusal("no_sealed_rules", "nothing is sealed yet: a first set of rules changes the answer for every call that no rule names, so it is decided whole, by a proposal, not by a gesture")
  }
  const built = applyGesture(snapshot.seal.seal.block, gesture)
  if (!built.ok) return built
  const block = built.block
  const hash = hashRulesBlock(block)
  const baseHash = snapshot.seal.seal.hash
  if (sameRules(snapshot.seal.seal.block, block)) return refusal("no_change", "the sealed rules already say this: there is nothing to confirm")

  const diff = diffRules(snapshot.seal.seal.block, block)
  const copyDiff = copy.state === "block" && copyHash !== baseHash ? diffRules(copy.block, block) : undefined

  let preview: DraftPreview | undefined
  const subject = subjectOf(gesture)
  if (subject !== undefined) {
    // After: the loader the gate uses, fed with the candidate as the seal and as the configuration's copy, which is what both will hold.
    const candidateSeal: SealRead = { kind: "ok", seal: { block, hash, author: "draft", channel: "draft", sealedAt: new Date(meta.now).toISOString() } }
    const afterLoaded = { input: loadRulesInput(configWith(config, block), deps.stateDir, candidateSeal), sealMissing: false }
    const call = { target: subject.target }
    const [before, after] = await Promise.all([
      previewForAgent({ operator: subject.agent, loaded: snapshot.loaded, call }),
      previewForAgent({ operator: subject.agent, loaded: afterLoaded, call }),
    ])
    const unchanged = sameDecision(before.decision, after.decision)
    const decider = deciderOf(after.decision)
    const because = unchanged
      ? `this change does not alter the answer for ${shown(subject.agent)} and ${shown(subject.target)}: the gate still ${describeDecision(after.decision)}${decider !== undefined ? `, because of ${shown(decider)}` : ", by the common answer"}`
      : `for ${shown(subject.agent)} and ${shown(subject.target)}: now the gate ${describeDecision(before.decision)}; after the change it ${describeDecision(after.decision)}`
    preview = {
      agent: subject.agent, target: subject.target,
      before: { words: describeDecision(before.decision), decision: before.decision },
      after: { words: describeDecision(after.decision), decision: after.decision },
      unchanged, because,
    }
  }

  const draft: Draft = {
    id: meta.id, owner: meta.owner, createdAt: meta.now, expiresAt: meta.now + meta.ttlMs,
    gesture, block, hash, baseHash, copyHash,
    changeHash: payloadSha256({ v: 1, hash, baseHash, copyHash }),
    diff, diffText: describeDiff(diff),
    ...(copyDiff !== undefined ? { copyDiff } : {}),
    ...(preview !== undefined ? { preview } : {}),
    notJudged: NOT_JUDGED,
  }
  return { ok: true, draft }
}
