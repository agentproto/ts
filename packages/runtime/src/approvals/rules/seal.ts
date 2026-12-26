/**
 * The sealed copy of the rules (AIP-7 §Writing rules).
 *
 * A block is sealed when a proven human wrote it: the seal stores the EXACT
 * block, its hash, the author, the channel that proved the human and the
 * date, in the daemon's state directory. The sealed copy is what decides.
 * When the block in the configuration differs, the sealed copy stays in force
 * and the difference is reported (`unsealed_change`): deleting a sealed `deny`
 * from the file loosens nothing.
 *
 * Limit, stated plainly: the daemon cannot stop a process that runs as the
 * same operating-system user and rewrites the daemon's own state files,
 * this seal included. The seal defends against the channels the daemon
 * serves (a session's `config_set`, an anonymous HTTP call, an edit of the
 * configuration file); it is not a defence against local code with the
 * operator's file rights. A seal whose hash does not match its block is
 * reported `seal_corrupt` and not trusted.
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { recordAuditEvent } from "@agentproto/governance-engine"

import { resolveApprovalsGovernanceConfig } from "../governance.js"
import { isHumanProof, type HumanProof } from "./human-proof.js"
import { parseRulesBlock } from "./parse.js"

export const RULES_SEAL_FILE = "rules-seal.json"

export interface RulesSeal {
  /** The exact block that was sealed. */
  block: unknown
  hash: string
  author: string
  channel: string
  sealedAt: string
}

export type SealRead =
  | { kind: "absent" }
  | { kind: "corrupt"; reason: string }
  | { kind: "ok"; seal: RulesSeal }

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (typeof value === "object" && value !== null) {
    const entries = Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
    return `{${entries.join(",")}}`
  }
  return JSON.stringify(value) ?? "null"
}

/** Hash of a block, independent of key order. */
export function hashRulesBlock(block: unknown): string {
  return createHash("sha256").update(stable(block)).digest("hex")
}

const sealPath = (dir: string): string => join(dir, RULES_SEAL_FILE)

export function readRulesSeal(dir: string): SealRead {
  const path = sealPath(dir)
  if (!existsSync(path)) return { kind: "absent" }
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<RulesSeal>
    if (typeof raw.hash !== "string" || typeof raw.author !== "string" || typeof raw.channel !== "string" || typeof raw.sealedAt !== "string" || !("block" in raw)) {
      return { kind: "corrupt", reason: "the seal is missing a field" }
    }
    if (hashRulesBlock(raw.block) !== raw.hash) return { kind: "corrupt", reason: "the sealed block does not match its hash" }
    return { kind: "ok", seal: raw as RulesSeal }
  } catch (err) {
    return { kind: "corrupt", reason: err instanceof Error ? err.message : String(err) }
  }
}

export class SealRefused extends Error {
  constructor(readonly code: "not_human_proof" | "unreadable_rules" | "history_failed", message: string) {
    super(message)
  }
}

/** Where the blocks a seal replaced are kept. */
export const RULES_HISTORY_DIR = "rules-history"

/**
 * Keeps the seal that is about to be replaced, whole, in `rules-history/<date>-<hash>.json` (mode 0600, never overwritten, never deleted here). The name
 * carries the date the seal was written AND its hash, so a block sealed, replaced, sealed again and replaced again leaves each of its lives.
 * Throws when it cannot be kept: a change that would lose the block it replaces is not made.
 */
function keepSeal(dir: string, seal: RulesSeal): void {
  const folder = join(dir, RULES_HISTORY_DIR)
  const name = `${seal.sealedAt.replace(/[^0-9A-Za-z]/g, "")}-${seal.hash.slice(0, 16)}.json`
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const path = join(folder, name)
    if (existsSync(path)) return
    const tmp = `${path}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(seal, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, path)
  } catch (err) {
    throw new SealRefused("history_failed", `the sealed rules this would replace could not be kept (${err instanceof Error ? err.message : String(err)}): nothing was changed`)
  }
}

/** What a caller adds to the audit line of a change: bounded text and ids, never a block. */
export interface SealAuditExtra {
  /** The difference, in words, cut to {@link AUDIT_DIFF_MAX}. */
  diff?: string
  /** The approval request the change was made on. */
  requestId?: string
}
export const AUDIT_DIFF_MAX = 2_000

/**
 * Seal a block. Refused without a minted {@link HumanProof} and for a block
 * that cannot be read. The audit line `approval.rule_changed` (the spec's `approval:rule-changed`, in the audit grammar `<entity>.<verb>`) is written first:
 * when it cannot be written, nothing is sealed.
 */
export async function sealRules(dir: string, block: unknown, proof: HumanProof, now: () => Date = () => new Date(), extra: SealAuditExtra = {}): Promise<RulesSeal> {
  if (!isHumanProof(proof)) throw new SealRefused("not_human_proof", "rules are sealed only on the proof of a human channel")
  const parsed = parseRulesBlock(block)
  if (parsed.state !== "ok") {
    throw new SealRefused("unreadable_rules", parsed.state === "unreadable" ? parsed.reason : "an empty block cannot be sealed")
  }
  if (parsed.rules.rejected.length > 0) throw new SealRefused("unreadable_rules", parsed.rules.rejected.join("; "))
  const previous = readRulesSeal(dir)
  if (previous.kind === "ok") keepSeal(dir, previous.seal)
  const seal: RulesSeal = {
    block, hash: hashRulesBlock(block), author: proof.actor, channel: proof.channel, sealedAt: now().toISOString(),
  }
  await recordAuditEvent(resolveApprovalsGovernanceConfig(dir), {
    actorKind: "user",
    actorId: proof.actor,
    entityType: "approval_rules",
    entityId: "approvals.rules",
    action: "approval.rule_changed",
    payload: {
      channel: proof.channel,
      decidedAt: proof.decidedAt,
      ...(previous.kind === "ok" ? { previousHash: previous.seal.hash } : {}),
      hash: seal.hash,
      ...(extra.diff !== undefined ? { diff: extra.diff.slice(0, AUDIT_DIFF_MAX) } : {}),
      ...(extra.requestId !== undefined ? { requestId: extra.requestId.slice(0, 120) } : {}),
    },
  })
  mkdirSync(dir, { recursive: true })
  const tmp = `${sealPath(dir)}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(seal, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, sealPath(dir))
  return seal
}
