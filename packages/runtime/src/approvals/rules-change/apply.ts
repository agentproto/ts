/**
 * Writing an approved `approvals.rules` block (AIP-7, "Writing rules"): the seal first, then the copy in the
 * configuration, so that the two say the same.
 *
 * The seal is what decides, but a block in the configuration that differs from it still counts when it is stricter:
 * a `deny` left in the old copy would go on applying after the owner removed it. So the copy is rewritten with the
 * seal. Between the two writes a marker (`rules-apply.json`) says which block was being written; a daemon that dies
 * there finishes the copy at its next read (`recoverRulesApply`), and drops the marker when the seal never moved.
 * The marker holds the hash of the copy the owner saw: the copy is finished only if it is still that one. Anything else
 * is somebody's later change, which is never overwritten: the marker goes, the difference is reported, and the seal
 * decides (an unsealed copy can only tighten).
 *
 * Only the engine builds the {@link HumanProof} this takes, from the verified decision of the owner. The block comes
 * from the pinned payload of the request, whose hash is checked here, never from what a preview said.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { CONFIG_FILE_PATH, updateConfig, type AgentprotoConfig } from "../../config/config.js"
import { payloadSha256 } from "../canonical.js"
import type { HumanProof } from "../rules/human-proof.js"
import { hashRulesBlock, readRulesSeal, sealRules, SealRefused } from "../rules/seal.js"
import type { ApprovalRecord } from "../types.js"
import { diffRules, describeDiff } from "./diff.js"
import type { RulesChangeOutcome } from "./kind.js"

export const RULES_APPLY_MARKER = "rules-apply.json"
/** The `baseHash` of a proposal made when nothing was sealed. */
export const NO_SEAL = "none"

export interface RulesChangePayload {
  block: unknown
  hash: string
  /** The seal the proposal starts from (`none` when nothing is sealed). */
  baseHash: string
  /** The block in the configuration the proposal started from (`none` when there is none): it is replaced too. */
  copyHash: string
  proposedBy: string
}

export type ConfigCopy = { state: "none" } | { state: "block"; block: unknown } | { state: "unreadable"; reason: string }

/** The `approvals.rules` block of a configuration already read and known to be an object. The one reading of the copy: applying a change and preparing one must agree on it. */
export function configCopyOf(config: object): ConfigCopy {
  const approvals: unknown = Object.hasOwn(config, "approvals") ? (config as { approvals?: unknown }).approvals : undefined
  if (typeof approvals !== "object" || approvals === null || !Object.hasOwn(approvals, "rules")) return { state: "none" }
  const block = (approvals as { rules?: unknown }).rules
  return block === undefined ? { state: "none" } : { state: "block", block }
}

/** The `approvals.rules` block the configuration holds now, read strictly. */
export function readConfigCopy(path: string): ConfigCopy {
  if (!existsSync(path)) return { state: "none" }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { state: "unreadable", reason: "the configuration is not an object" }
    return configCopyOf(parsed)
  } catch (err) {
    return { state: "unreadable", reason: err instanceof Error ? err.message : String(err) }
  }
}

export const copyHashOf = (copy: ConfigCopy): string | "unreadable" => (copy.state === "none" ? NO_SEAL : copy.state === "block" ? hashRulesBlock(copy.block) : "unreadable")

export const configPathOf = (deps: { configPath?: string }): string => deps.configPath ?? CONFIG_FILE_PATH()

export interface RulesApplyDeps {
  stateDir: string
  configPath?: string
  /** Where a recovery that could not finish says so. Default: the daemon's error output. */
  report?: (line: string) => void
  /** Tests make the second write fail. */
  writeConfig?: (block: unknown, path: string) => Promise<void>
}

const markerPath = (dir: string): string => join(dir, RULES_APPLY_MARKER)

export const sealedHash = (dir: string): string | "corrupt" => {
  const seal = readRulesSeal(dir)
  return seal.kind === "absent" ? NO_SEAL : seal.kind === "ok" ? seal.seal.hash : "corrupt"
}

async function writeConfigCopy(block: unknown, path: string): Promise<void> {
  // Under the configuration lock, read strictly, written only over the bytes read: it never puts back a copy of the file from before another writer's change
  // (a phone connection revoke, a slot swap), and never rewrites a file it cannot read.
  await updateConfig(current => {
    const cfg = current as Record<string, unknown>
    const approvals = typeof cfg.approvals === "object" && cfg.approvals !== null ? (cfg.approvals as Record<string, unknown>) : {}
    return { config: { ...cfg, approvals: { ...approvals, rules: block } } as AgentprotoConfig, value: undefined }
  }, { path })
}

/** One apply at a time: the base hash is read and the seal written without another apply in between. */
let chain: Promise<unknown> = Promise.resolve()

export function applyRulesChange(deps: RulesApplyDeps, record: ApprovalRecord, payload: unknown, proof: HumanProof): Promise<RulesChangeOutcome> {
  const run = chain.then(() => apply(deps, record, payload, proof))
  chain = run.catch(() => undefined)
  return run
}

/** The pinned proposal, only if it is the one the record names (the hash of its content) and its block is the one it says (the hash of the block). */
function pinned(record: ApprovalRecord, payload: unknown): Partial<RulesChangePayload> & { hash: string } | undefined {
  const p = payload as Partial<RulesChangePayload> | undefined
  if (p === undefined || payloadSha256(payload) !== record.payloadHash || typeof p.hash !== "string" || hashRulesBlock(p.block) !== p.hash) return undefined
  return p as Partial<RulesChangePayload> & { hash: string }
}

async function apply(deps: RulesApplyDeps, record: ApprovalRecord, payload: unknown, proof: HumanProof): Promise<RulesChangeOutcome> {
  const p = pinned(record, payload)
  if (p === undefined || typeof p.baseHash !== "string" || typeof p.copyHash !== "string") {
    return { applied: false, reason: "payload_mismatch", message: "the pinned proposal does not match its hash: nothing was written" }
  }
  await recover(deps)
  const now = sealedHash(deps.stateDir)
  if (now !== p.baseHash) {
    return { applied: false, reason: "seal_changed", message: "the sealed rules changed since this proposal was made: nothing was written. Propose again from the current rules." }
  }
  // The copy in the configuration is replaced too: it must still be the one the owner was shown.
  const copyNow = copyHashOf(readConfigCopy(configPathOf(deps)))
  if (copyNow !== p.copyHash) {
    return { applied: false, reason: copyNow === "unreadable" ? "config_unreadable" : "copy_changed", message: "the rules in the configuration changed since this proposal was made, or cannot be read: nothing was written. Propose again from what is there now." }
  }
  mkdirSync(deps.stateDir, { recursive: true })
  const tmp = `${markerPath(deps.stateDir)}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify({ hash: p.hash, block: p.block, copyHash: p.copyHash }) + "\n", { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, markerPath(deps.stateDir))
  try {
    const before = readRulesSeal(deps.stateDir)
    await sealRules(deps.stateDir, p.block, proof, undefined, {
      diff: describeDiff(diffRules(before.kind === "ok" ? before.seal.block : undefined, p.block)),
      requestId: record.id,
    })
  } catch (err) {
    rmSync(markerPath(deps.stateDir), { force: true })
    if (err instanceof SealRefused && err.code === "history_failed") return { applied: false, reason: "history_failed", message: err.message }
    return { applied: false, reason: "apply_failed", message: `the rules could not be sealed: ${err instanceof Error ? err.message : String(err)}` }
  }
  try {
    await (deps.writeConfig ?? writeConfigCopy)(p.block, configPathOf(deps))
    rmSync(markerPath(deps.stateDir), { force: true })
  } catch (err) {
    // The seal is written and decides; the marker stays so the copy is finished at the next read.
    return { applied: true, reason: "config_copy_pending", message: `sealed; the configuration copy will be rewritten at the next read (${err instanceof Error ? err.message : String(err)})` }
  }
  return { applied: true }
}

/** Finish a write a stop left half done, after any apply in flight. Cheap when there is nothing to finish. */
export function recoverRulesApply(deps: RulesApplyDeps): Promise<RulesRecovery> {
  if (!existsSync(markerPath(deps.stateDir))) return Promise.resolve("none")
  const run = chain.then(() => recover(deps))
  chain = run.catch(() => undefined)
  return run
}

/** `none`: nothing to do. `finished`: the copy was the one the owner saw and now says what the seal says. `already`: it already did.
 *  `diverged`: somebody changed it since, nothing was written. `dropped`: the seal never moved, or the marker was unreadable. */
export type RulesRecovery = "none" | "finished" | "already" | "diverged" | "dropped"

async function recover(deps: RulesApplyDeps): Promise<RulesRecovery> {
  if (!existsSync(markerPath(deps.stateDir))) return "none"
  const drop = (): void => rmSync(markerPath(deps.stateDir), { force: true })
  let marker: { hash?: unknown; block?: unknown; copyHash?: unknown }
  try {
    marker = JSON.parse(readFileSync(markerPath(deps.stateDir), "utf8")) as typeof marker
  } catch {
    drop()
    return "dropped"
  }
  const seal = readRulesSeal(deps.stateDir)
  if (seal.kind !== "ok" || seal.seal.hash !== marker.hash) {
    drop()
    return "dropped"
  }
  const now = copyHashOf(readConfigCopy(configPathOf(deps)))
  if (now === seal.seal.hash) {
    drop()
    return "already"
  }
  if (typeof marker.copyHash === "string" && now === marker.copyHash) {
    await (deps.writeConfig ?? writeConfigCopy)(seal.seal.block, configPathOf(deps))
    drop()
    return "finished"
  }
  drop()
  ;(deps.report ?? (line => process.stderr.write(`${line}\n`)))(`[approvals] the rules in the configuration changed after the owner approved a change and before it was finished: they were left as they are. The sealed rules decide; an unsealed copy can only tighten them.`)
  return "diverged"
}

/**
 * What became of a proposal the owner approved before the daemon stopped, with no outcome written: the seal either
 * holds exactly that block or it does not. Never writes: a late application nobody is watching is not offered.
 */
export function settleRulesChange(deps: RulesApplyDeps, record: ApprovalRecord, payload: unknown): RulesChangeOutcome {
  // The same integrity check the application makes. A payload that no longer matches its record says nothing about what the seal holds.
  const p = pinned(record, payload)
  if (p === undefined) return { applied: false, reason: "payload_mismatch", message: "the pinned proposal does not match its hash, so it cannot be known whether it was written: look at the sealed rules" }
  const seal = readRulesSeal(deps.stateDir)
  if (seal.kind === "ok" && seal.seal.hash === p.hash) return { applied: true, reason: "sealed_before_stop" }
  return { applied: false, reason: "interrupted", message: "the daemon stopped after the yes and before the rules were sealed: nothing was written. Propose again." }
}
