/**
 * What the panel does with a draft: prepare it, send it for confirmation, cancel what it sent, say where it stands.
 *
 * Sending opens ONE request of the kind `rules_change` (the one an agent's proposal opens), from the draft. It writes no rule: the request is
 * answered by the owner on the phone, or by the operator at the terminal, and either answer goes through the engine and `applyRulesChange`.
 * A reader (the panel's read grant) acts on ITS draft and ITS request only; the state of anyone else's is "unknown".
 */

import type { ApprovalsEngine } from "../engine.js"
import { newOperationId } from "../request-intake/operation-id.js"
import { ApprovalError, type ApprovalRecord } from "../types.js"
import { RULES_APPLY_MARKER, configPathOf, copyHashOf, readConfigCopy, sealedHash, type RulesChangePayload } from "../rules-change/apply.js"
import { RULES_CHANGE_KIND } from "../rules-change/kind.js"
import { OPERATOR_TERMINAL_CHANNEL } from "../rules-change/engine-glue.js"
import { mintRulesChangeMark } from "../rules-change/mark.js"
import { openingOf, rulesChangeRequest } from "../rules-change/request.js"
import { hashRulesBlock, readRulesSeal } from "../rules/seal.js"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { createDraft, type CreateDraft } from "./create.js"
import type { Draft } from "./draft.js"
import { NOT_JUDGED } from "./draft.js"
import { draftStore, type DraftStore } from "./store.js"

/** Who a request opened from the panel says proposed it: one identity, so that only one is open at a time. */
export const PANEL_PROPOSER = "panel"

export type PanelRefusalCode =
  | "no_draft" | "request_open" | "panel_request_open" | "rules_moved" | "unknown" | "not_open"
  | "seal_corrupt" | "write_unfinished" | "no_sealed_rules" | "refused_content" | "send_failed"

export interface PanelRefusal { ok: false; code: PanelRefusalCode; message: string }

/** What the page is told of a request: where it stands, never anything it could use to answer it. */
export interface RequestView {
  id: string
  status: string
  expiresAt?: string
  /** False when no channel but the terminal can answer it: the panel says the operator must confirm at the terminal. */
  phone: boolean
  /** What came of the answer: whether anything was written, and why not. */
  outcome?: { applied: boolean; reason?: string; message?: string }
  decided?: { decision: string; channel: string; decidedAt: string }
}

export interface PanelState { draft?: Draft; request?: RequestView }

export interface PanelService {
  create(owner: string, gesture: unknown): Promise<CreateDraft>
  state(owner: string, engine: ApprovalsEngine): PanelState
  send(owner: string, engine: ApprovalsEngine): Promise<{ ok: true; request: RequestView } | PanelRefusal>
  cancel(owner: string, engine: ApprovalsEngine): Promise<{ ok: true; request: RequestView } | PanelRefusal>
}

const refuse = (code: PanelRefusalCode, message: string): PanelRefusal => ({ ok: false, code, message })

export const requestViewOf = (r: ApprovalRecord): RequestView => ({
  id: r.id, status: r.status,
  ...(r.expiresAt !== undefined ? { expiresAt: r.expiresAt } : {}),
  phone: r.channels.some(c => c !== OPERATOR_TERMINAL_CHANNEL),
  ...(r.rulesOutcome !== undefined ? { outcome: r.rulesOutcome } : {}),
  ...(r.decision !== undefined ? { decided: { decision: r.decision.decision, channel: r.decision.channel, decidedAt: r.decision.decidedAt } } : {}),
})

/** The texts the approval page shows first for a draft: what the real gate says before and after, and what it does not judge. Nothing else goes in `notes`. */
export function notesOfDraft(draft: Draft): string[] {
  const p = draft.preview
  const gate = p === undefined
    ? "No agent and tool were named, so the change was not tried on the gate: the answer for a given agent and tool is not shown."
    : `What the gate says, before and after: ${p.because}. Before: ${p.before.words}. After: ${p.after.words}.`
  return [gate, `Not judged here: ${NOT_JUDGED.join("; ")}.`]
}

/** Every pending request of the kind that the panel opened. */
const panelRequests = (engine: ApprovalsEngine): ApprovalRecord[] =>
  engine.list({ status: "pending" }).filter(r => r.kind === RULES_CHANGE_KIND && (engine.getPayload(r.id) as Partial<RulesChangePayload> | undefined)?.proposedBy === PANEL_PROPOSER)

export function createPanelService(opts: { store: DraftStore; stateDir: () => string; configPath?: string }): PanelService {
  const sent = new Map<string, string>()
  const deps = () => ({ stateDir: opts.stateDir(), configPath: configPathOf({ ...(opts.configPath !== undefined ? { configPath: opts.configPath } : {}) }) })
  const requestOf = (owner: string, engine: ApprovalsEngine): RequestView | undefined => {
    const id = sent.get(owner)
    const record = id === undefined ? undefined : engine.get(id)
    return record === undefined ? undefined : requestViewOf(record)
  }
  return {
    create: (owner, gesture) => createDraft(deps(), opts.store, owner, gesture),
    state(owner, engine) {
      const draft = opts.store.current(owner)
      const request = requestOf(owner, engine)
      return { ...(draft !== undefined ? { draft } : {}), ...(request !== undefined ? { request } : {}) }
    },
    async send(owner, engine) {
      const draft = opts.store.current(owner)
      if (draft === undefined) return refuse("no_draft", "there is no draft to send: prepare one again (a draft lives ten minutes)")
      const mine = requestOf(owner, engine)
      if (mine?.status === "pending") return refuse("request_open", "this draft was already sent and is waiting for an answer")
      if (panelRequests(engine).length > 0) return refuse("panel_request_open", "a request from the panel is still waiting for an answer, and only one waits at a time. Answer it on the phone or with `agentproto approvals confirm`, or wait until it expires; the panel that sent it can cancel it while its grant lasts")
      // The rules must still be the ones the draft was made from: sealed block, configuration copy, and the draft itself.
      const { stateDir, configPath } = deps()
      if (existsSync(join(stateDir, RULES_APPLY_MARKER))) return refuse("write_unfinished", "a rules write was left half done: it finishes at the next call, then prepare the change again")
      const base = sealedHash(stateDir)
      if (base === "corrupt") return refuse("seal_corrupt", "the sealed rules cannot be read: nothing is sent")
      if (base === "none") return refuse("no_sealed_rules", "nothing is sealed: a first set of rules is decided whole, by a proposal")
      const copy = readConfigCopy(configPath)
      if (base !== draft.baseHash || copyHashOf(copy) !== draft.copyHash || hashRulesBlock(draft.block) !== draft.hash) {
        return refuse("rules_moved", "the rules changed since this draft was prepared: prepare the change again from what is there now")
      }
      const seal = readRulesSeal(stateDir)
      if (seal.kind !== "ok") return refuse("seal_corrupt", "the sealed rules cannot be read: nothing is sent")
      const built = rulesChangeRequest({ block: draft.block, sealedBlock: seal.seal.block, baseHash: base, copy, copyHash: draft.copyHash, proposedBy: PANEL_PROPOSER, notes: notesOfDraft(draft) })
      try {
        const { record } = engine.openRequest(
          {
            ...openingOf(built),
            facts: { source: { type: "host", id: "approvals_panel", verified: true }, category: "authority", control: "host" },
            // A content the owner refused is not offered again as it is: the engine checks it (`enforceRefusal`).
            intake: { operationId: newOperationId(), personal: true, enforceRefusal: true },
            ruleChangeMark: mintRulesChangeMark(),
          },
          { operator: true },
        )
        for (const [k, v] of sent) if (engine.get(v)?.status !== "pending") sent.delete(k)
        sent.set(owner, record.id)
        return { ok: true, request: requestViewOf(record) }
      } catch (err) {
        if (err instanceof ApprovalError) return refuse(err.code === "refused_content" ? "refused_content" : "send_failed", err.message)
        return refuse("send_failed", err instanceof Error ? err.message : String(err))
      }
    },
    async cancel(owner, engine) {
      const id = sent.get(owner)
      const record = id === undefined ? undefined : engine.get(id)
      if (id === undefined || record === undefined) return refuse("unknown", "there is nothing of yours to cancel")
      if (record.status !== "pending") return refuse("not_open", "this request is no longer waiting for an answer")
      try {
        return { ok: true, request: requestViewOf(await engine.cancel(id, { operator: true }, { reason: "cancelled from the approvals panel" })) }
      } catch (err) {
        return refuse("not_open", err instanceof Error ? err.message : String(err))
      }
    },
  }
}

let shared: PanelService | undefined
/** The daemon's service: its store is the daemon's, empty at every start. */
export const panelService = (stateDir: () => string): PanelService => (shared ??= createPanelService({ store: draftStore(), stateDir }))
export const resetPanelServiceForTests = (): void => { shared = undefined }
