/**
 * The gate: one place that turns "this agent is about to call this target"
 * into a decision, for every site (app tools, imported tools, the harness's
 * own permission, the daemon's tools, created tools). Without an
 * `approvals.rules` block it does not resolve anything: the site keeps the
 * path it follows today, except that a `deny` of hooks.json refuses.
 */

import { randomUUID } from "node:crypto"

import { canonicalPayloadFor, sha256Hex } from "../canonical.js"
import { demandeurOfRequester, type Demandeur } from "../request-intake/demandeur.js"
import { newOperationId } from "../request-intake/operation-id.js"
import { normalizeSubjects } from "../request-intake/subjects.js"
import type { ApprovalForCallQuery, RefusalQuery, RequestClass } from "../request-intake/lookup.js"
import type { RequestIntake } from "../request-intake/admit.js"
import type { Facts } from "../rules/conditions.js"
import { resolvePolicy } from "../rules/resolve.js"
import { letsThrough } from "../rules/types.js"
import type { AgentIdentity, ExceptionSpec, PolicyCall, PolicyResolution, ResponderStep, RuleReport, RulesInput, Verdict } from "../rules/types.js"
import { ApprovalError, type ResponderStepRecord } from "../types.js"
import type { ApprovalControl, ApprovalHostFacts, ApprovalSource } from "../classification.js"
import { buildRefusal, codeOfResolution } from "./refusal.js"
import { holdForApproval, type HoldEngine, type HoldOptions, type HoldResult } from "./hold.js"
import { readRulesNow } from "./rules-read.js"
import type { NoticeInput } from "../notices.js"
import type { AssessCall, GateAssessment, GateCall, GateDecision, GateOpen, PassVerdict } from "./types.js"

export interface LoadedRules {
  input: RulesInput
  /** No seal file, but the journal says rules were sealed once. */
  sealMissing: boolean
}

export interface CallGateDeps {
  /** Reads the configuration and the seal now. `"unreadable"`: the configuration could not be read. */
  loadRules: () => Promise<LoadedRules | "unreadable">
  chainOf: (sessionId: string | undefined) => { agent: AgentIdentity; launchers: AgentIdentity[] }
  attestedOperatorOf: (sessionId: string) => string | undefined
  /** The no that still binds this content for this requester, if any (a call under `allow` is held to it too). */
  findRefusal?: (query: RefusalQuery) => { id: string } | undefined
  findApprovalForCall: (query: ApprovalForCallQuery) => { record: { id: string; policyRuleId?: string; policyRuleIds?: string[]; control?: ApprovalControl; source?: ApprovalSource }; class: RequestClass } | undefined
  /** Uses an approval once, for the session that holds it. Throws when the content differs or it was used. */
  consume?: (id: string, sessionId: string | undefined, payload: unknown) => void
  /** The engine a daemon tool opens its request on and waits on. */
  engine?: HoldEngine
  /** Writes the notice of a `notify`, before the call goes through; throws when it cannot. Absent: nothing can be written, so a `notify` asks. */
  writeNotice?: (notice: NoticeInput) => void
  /** Told once about each distinct report (unsealed rules, a seal that went missing). */
  onReport?: (report: RuleReport) => void
  now?: () => number
}

/** What `approval_request` opens for an exception the agent asks for after a refusal. */
export interface ExceptionOpening {
  target: string
  payload: unknown
  title: string
  preview: unknown
  facts: ApprovalHostFacts
  intake: RequestIntake
}

export interface CallGate {
  /** A look (`look`, `peek`): reads what the call would get. Writes no notice and never answers `pass`. */
  check(call: AssessCall): Promise<GateAssessment>
  /** A call about to run. A `pass` lets it through: the notice of a `notify` is written before it is answered. */
  check(call: GateCall): Promise<GateDecision>
  /** The request for the refusal `refusalId`, for the session that was refused. Throws an `ApprovalError`. */
  exception(refusalId: string, sessionId: string | undefined): ExceptionOpening
  /** Opens the request an `ask` decision named and waits for the answer; uses the approval once it is yes. */
  hold(call: GateCall, g: Extract<GateDecision, { kind: "ask" }>, opts?: HoldOptions): Promise<HoldResult>
  /** Uses the approval `check` found (`approved`), for a site that has no engine of its own. */
  consume(id: string, sessionId: string | undefined, payload: unknown): void
}

const OWNER: ResponderStep[] = [{ who: "owner" }]
const REFUSAL_TTL_MS = 60 * 60_000
const REFUSALS_MAX = 256

interface RefusalContext {
  sessionId: string | undefined
  target: string
  payload: unknown
  subjects: string[]
  rule: string | undefined
  ruleIds: string[]
  exception: ExceptionSpec
  operationId: string
  at: number
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every(x => b.includes(x))

const hasBlock = (input: RulesInput): boolean =>
  input.sealed.state !== "absent" || input.unsealed.state !== "absent" || (input.reports ?? []).some(r => r.code === "seal_corrupt")

/** The rules as the resolution reads them: one answer that asks the owner (nothing can be read, or the seal vanished). */
function askOwner(reports: RuleReport[]): PolicyResolution {
  return {
    verdict: "ask", source: "unreadable", final: false, origin: { kind: "unreadable", copy: "none" }, origins: [{ kind: "unreadable", copy: "none" }],
    ruleIds: [], reason: "unknown", step: 3, responders: OWNER, delegable: false, identified: false, doubt: false, reports,
  }
}

function stepsOf(resolution: PolicyResolution): ResponderStepRecord[] {
  return resolution.responders.map(step => (step.timeoutMs === undefined && resolution.timeoutMs !== undefined ? { ...step, timeoutMs: resolution.timeoutMs } : step))
}

/** Nothing can be read: the owner is asked, but a refusal the host already holds still refuses. */
export function askOrRefusePolicy(call: PolicyCall, reports: RuleReport[]): PolicyResolution {
  const refused = resolvePolicy({ agent: {}, rules: { sealed: { state: "absent" }, unsealed: { state: "absent" } }, call })
  return refused.final ? refused : askOwner(reports)
}

/**
 * What the gate resolves for a call once it has loaded the rules, in one pure function: a configuration that cannot be read, or a seal that
 * vanished, asks the owner (a refusal still refuses). The gate and the read-only explanations both use it, so they cannot answer differently.
 */
export function resolveLoaded(
  loaded: LoadedRules | "unreadable",
  chain: () => { agent: AgentIdentity; launchers: AgentIdentity[] },
  call: PolicyCall,
  deps?: { policyVerdict?: (ref: string) => Verdict | undefined },
  /** The facts the host read for this call, passed beside the call: a caller and a server never fill them. */
  facts?: Facts,
): { resolution: PolicyResolution | undefined; reports: RuleReport[] } {
  if (loaded === "unreadable") {
    const reports: RuleReport[] = [{ code: "config_unreadable", message: "the configuration could not be read; the owner is asked instead of reading it as no rules" }]
    return { resolution: askOrRefusePolicy(call, reports), reports }
  }
  let reports = loaded.input.reports ?? []
  let resolution: PolicyResolution | undefined
  if (hasBlock(loaded.input)) {
    const c = chain()
    resolution = resolvePolicy({ agent: c.agent, launchers: c.launchers, rules: loaded.input, call, ...(deps ? { deps } : {}), ...(facts !== undefined ? { facts } : {}) })
  }
  if (loaded.sealMissing) {
    // The sealed rules are gone: nothing can say what they allowed. A refusal still refuses; anything looser asks the owner.
    if (!reports.some(r => r.code === "seal_corrupt")) reports = [...reports, { code: "seal_missing", message: "the rules seal is gone while the journal records sealed rules; the owner is asked" }]
    if (resolution?.verdict !== "deny" && resolution?.final !== true) resolution = askOrRefusePolicy(call, reports)
  }
  return { resolution, reports }
}

/** Whether one exact target is allowed by a single sealed rule; fails closed on an unreadable config, a missing seal or any report. */
export async function allowSealedRule(
  target: string | undefined,
  configPath: string,
  stateDir: string,
  operator?: string,
): Promise<boolean> {
  if (target === undefined) return false
  const loaded = await readRulesNow(configPath, stateDir)
  if (loaded === "unreadable" || loaded.sealMissing || loaded.input.reports?.length) return false
  const decision = resolvePolicy({
    agent: operator ? { operator } : {},
    call: { target },
    rules: loaded.input,
  })
  return decision.verdict === "allow" && decision.source === "sealed" &&
    decision.ruleIds.length === 1 && decision.ruleIds[0]?.endsWith(`:${target}`) === true
}

export function createCallGate(deps: CallGateDeps): CallGate {
  const now = deps.now ?? Date.now
  const refusals = new Map<string, RefusalContext>()
  const reported = new Set<string>()

  const remember = (ctx: Omit<RefusalContext, "at">): string => {
    for (const [id, c] of refusals) if (now() - c.at > REFUSAL_TTL_MS) refusals.delete(id)
    while (refusals.size >= REFUSALS_MAX) refusals.delete(refusals.keys().next().value as string)
    const id = `ref_${randomUUID().replace(/-/g, "").slice(0, 16)}`
    refusals.set(id, { ...ctx, at: now() })
    return id
  }

  const policyCallOf = (call: GateCall | AssessCall): PolicyCall => {
    const { site: _s, sessionId: _i, unidentified: _u, payload: _p, facts: _f, hookDeny: _h, hardenOnly: _o, alwaysAsk: _a, policyVerdict: _v, operationId: _op, peek: _k, look: _l, shown: _w, presented: _pr, incomparable: _c, acceptApproval: _aa, noException: _ne, pageOnly: _po, ...rest } = call
    return rest
  }

  async function verdictsOf(call: GateCall | AssessCall): Promise<Map<string, Verdict | undefined>> {
    const out = new Map<string, Verdict | undefined>()
    if (call.policyVerdict === undefined) return out
    const refs = new Set<string>()
    for (const s of [call, ...(call.subjects ?? [])]) {
      for (const p of s.policies ?? []) refs.add(p)
      if (s.declaredDefault?.startsWith("policy:")) refs.add(s.declaredDefault.slice("policy:".length))
    }
    for (const ref of refs) out.set(ref, await call.policyVerdict(ref).catch(() => undefined))
    return out
  }

  const askOrRefuse = (call: GateCall | AssessCall, reports: RuleReport[]): PolicyResolution => askOrRefusePolicy(policyCallOf(call), reports)

  /** The agent of the chain, only as far as the launch attested it. */
  const agentOf = (sessionId: string | undefined): string | undefined => deps.chainOf(sessionId).agent.operator

  /** Writes the notice of a call about to go through. A report says why it could not, never what was in it. */
  function notice(call: GateCall | AssessCall, operationId: string, ruleIds: string[]): RuleReport | undefined {
    const failed = (why: string): RuleReport => ({ code: "notice_unwritable", message: `the notice of a \`notify\` could not be written (${why}); the owner is asked` })
    if (deps.writeNotice === undefined) return failed("no notice store")
    try {
      const agent = agentOf(call.sessionId)
      deps.writeNotice({
        ...(agent !== undefined ? { agent } : {}),
        target: call.target,
        policyRuleIds: ruleIds,
        payload: call.payload,
        shown: call.shown ?? call.input ?? call.matchString ?? call.payload,
        ...(call.incomparable ? { incomparable: true as const } : {}),
        operationId,
      })
      return undefined
    } catch (err) {
      return failed((err as NodeJS.ErrnoException).code ?? (err as Error).name)
    }
  }

  /** `passes` is how the two doors differ: what a call that goes through is answered. */
  async function decide<P>(call: GateCall | AssessCall, passes: (base: { operationId: string; reports: RuleReport[]; source?: PolicyResolution["source"] }, verdict: PassVerdict, ruleIds: string[]) => P | RuleReport): Promise<Exclude<GateDecision, { kind: "pass" }> | P> {
    const operationId = call.operationId ?? newOperationId()
    const loaded = await deps.loadRules()
    const verdicts = loaded !== "unreadable" && hasBlock(loaded.input) ? await verdictsOf(call) : new Map<string, Verdict | undefined>()
    const settled = resolveLoaded(loaded, () => deps.chainOf(call.sessionId), policyCallOf(call), { policyVerdict: ref => verdicts.get(ref) }, call.facts)
    // A copy: the array belongs to rules the reader keeps between calls, and this call may add its own report.
    const reports = [...settled.reports]
    let resolution: PolicyResolution | undefined = settled.resolution
    let noticeFailed = false
    const tell = (r: RuleReport): void => {
      if (!reported.has(r.message)) { reported.add(r.message); deps.onReport?.(r) }
    }
    reports.forEach(tell)
    const base = { operationId, reports, ...(resolution !== undefined ? { source: resolution.source } : {}), ...(call.facts !== undefined ? { facts: call.facts } : {}) }
    const subjects = normalizeSubjects(call.target, (call.subjects ?? []).map(s => s.target))
    const demandeur: Demandeur = demandeurOfRequester(call.sessionId !== undefined ? { sessionId: call.sessionId } : call.unidentified !== undefined ? { sessionId: call.unidentified } : { operator: true }, deps.attestedOperatorOf)
    const found = (): ReturnType<CallGateDeps["findApprovalForCall"]> => {
      const hit = deps.findApprovalForCall({ demandeur, target: call.target, payloadHash: sha256Hex(canonicalPayloadFor(call.payload)), subjects })
      if (hit === undefined || call.acceptApproval === undefined) return hit
      return call.acceptApproval({ class: hit.class, control: hit.record.control, source: hit.record.source }) ? hit : undefined
    }

    // A refusal: a final one no rule changes, a rule's `deny`, or the `deny` of hooks.json (the stricter wins; a rule's own exception first).
    let denial: { code: ReturnType<typeof codeOfResolution> | "hook_denied"; rule?: string; ruleIds: string[]; final: boolean; exception: ExceptionSpec } | undefined
    if (resolution?.final === true) {
      denial = { code: codeOfResolution(resolution), ruleIds: [], final: true, exception: "none" }
    } else if (resolution?.verdict === "deny") {
      denial = { code: "rule_denied", ...(resolution.rule !== undefined ? { rule: resolution.rule } : {}), ruleIds: resolution.ruleIds, final: false, exception: resolution.exception ?? OWNER }
    } else if (call.hookDeny !== undefined) {
      const rule = `hooks.json:${call.hookDeny.rule}`
      denial = { code: "hook_denied", rule, ruleIds: [rule], final: false, exception: OWNER }
    }
    if (denial !== undefined) {
      if (!denial.final && call.peek !== true) {
        const approved = found()
        // An exception is for the rule it departed from: a closed door (`none`), another rule, or a rule added since lifts nothing, and the approval is not used.
        const sameRule = approved !== undefined
          && denial.exception !== "none"
          && denial.rule !== undefined // an answer with no rule name is never matched: no exception is recognised for it
          && approved.record.policyRuleId === denial.rule
          && sameSet(approved.record.policyRuleIds ?? [], denial.ruleIds)
        if (approved?.class === "exception" && sameRule) return { ...base, kind: "approved", id: approved.record.id, exception: true }
      }
      // Only a caller the daemon can recognise can be found again by its next call: no one else is offered an exception.
      const recognisable = call.sessionId !== undefined && demandeur.sessionId !== undefined
      const exception = recognisable && call.noException !== true ? denial.exception : "none"
      const refusalId = !denial.final && exception !== "none" && call.peek !== true
        ? remember({ sessionId: call.sessionId, target: call.target, payload: call.payload, subjects, rule: denial.rule, ruleIds: denial.ruleIds, exception, operationId })
        : undefined
      return {
        ...base, kind: "refuse",
        refusal: buildRefusal({ code: denial.code, target: call.target, ...(denial.rule !== undefined ? { rule: denial.rule } : {}), ruleIds: denial.ruleIds, final: denial.final, exception, ...(refusalId !== undefined ? { refusalId } : {}) }),
      }
    }

    // No rule names this call and no `"*"` was written: the answer is only the default of AIP-7, `ask`. A site that already holds the call itself (the harness prompt) keeps the path it follows today.
    const onlyImpliedAsk = call.pathWithoutRule === true && resolution?.impliedDefault === true
    // A tool declared `approve` is asked every time: a rule that asks keeps its own responders, anything looser (no block, no rule, `allow`) asks the owner.
    if (call.alwaysAsk === true && resolution?.verdict !== "ask") resolution = { ...askOwner(reports), reason: "declared-default" }
    if (resolution === undefined || resolution.verdict === undefined || (call.alwaysAsk !== true && (call.hardenOnly === true || onlyImpliedAsk))) return { ...base, kind: "path" }
    if (letsThrough(resolution.verdict)) {
      const verdict = resolution.verdict as PassVerdict
      // Every origin is judged, not the first: one subject that rests on rules nobody can read or nobody sealed is not an allow.
      const doubtful = resolution.origins.some(o => o.kind === "unreadable" || o.copy === "unsealed")
      if (!doubtful) {
        // A no a human gave to this content still binds a call a rule lets through: the rule says who may call, not that a refused content may.
        const refused = call.peek === true ? undefined : deps.findRefusal?.({ demandeur, target: call.target, payloadHash: sha256Hex(canonicalPayloadFor(call.payload)) })
        if (refused !== undefined) {
          return { ...base, kind: "refuse", refusal: { code: "refused_content", target: call.target, ruleIds: resolution.ruleIds, final: false, exception: "none", message: `${call.target} is refused: this content was refused by request ${refused.id}; nothing was run. Reopen it with approval_request { reopens: "${refused.id}", reopenReason: "<new reason>" } and the same content.` } }
        }
        const passed = passes(base, verdict, resolution.ruleIds)
        if (!isReport(passed)) return passed
        // No notice, no passage: the call is asked, and never goes through as if it were allowed.
        noticeFailed = true
        reports.push(passed)
        tell(passed)
        resolution = { ...resolution, verdict: "ask", responders: OWNER, delegable: false }
      } else {
        resolution = askOrRefuse(call, reports)
      }
    }
    const approved = call.peek === true ? undefined : found()
    if (approved !== undefined) return { ...base, kind: "approved", id: approved.record.id, ...(approved.class === "exception" ? { exception: true as const } : {}) }
    const steps = stepsOf(resolution)
    const open: GateOpen = {
      facts: { ...(noticeFailed ? { reason: "unknown" as const, noticeUnwritable: true as const } : { reason: resolution.reason }), ...(resolution.rule !== undefined ? { policyRuleId: resolution.rule } : {}), ...(steps.length > 0 ? { responders: steps } : {}), ...(resolution.reading !== undefined ? { reading: resolution.reading } : {}) },
      intake: {
        operationId, reuse: true, enforceRefusal: true,
        ...(subjects.length > 0 ? { subjects } : {}),
        ...(resolution.ruleIds.length > 0 ? { policyRuleIds: resolution.ruleIds } : {}),
      },
    }
    // Where the question comes from is what the rules engine says about every origin, never a comparison of text.
    // An agent the engine cannot name has its answer folded into one origin (`unidentified`): `reason` then says whether a rule or only the fallback spoke.
    // A question raised because a notice could not be written is not the default asking: nothing may answer it in the owner's place.
    const fromDefaults = !noticeFailed && resolution.source === "sealed" && (resolution.reason === "no-rule" || resolution.reason === "declared-default") && resolution.origins.length > 0
      && resolution.origins.every(o => (o.kind === "star" || o.kind === "declared-default" || o.kind === "unidentified") && o.copy === "sealed")
    return { ...base, kind: "ask", open, ...(fromDefaults ? { fromDefaults: true as const } : {}) }
  }

  const isReport = (x: unknown): x is RuleReport => typeof x === "object" && x !== null && "code" in x && !("kind" in x)

  function check(call: AssessCall): Promise<GateAssessment>
  function check(call: GateCall): Promise<GateDecision>
  function check(call: GateCall | AssessCall): Promise<GateDecision | GateAssessment> {
    if (call.peek === true || call.look === true) {
      return decide<Extract<GateAssessment, { kind: "would-pass" }>>(call, (base, verdict, ruleIds) => ({ ...base, kind: "would-pass", verdict, ruleIds }))
    }
    return decide<Extract<GateDecision, { kind: "pass" }>>(call, (base, verdict, ruleIds) =>
      (verdict === "notify" ? notice(call, base.operationId, ruleIds) : undefined) ?? { ...base, kind: "pass", verdict, ruleIds })
  }

  function exception(refusalId: string, sessionId: string | undefined): ExceptionOpening {
    const ctx = refusals.get(refusalId)
    if (ctx !== undefined && now() - ctx.at > REFUSAL_TTL_MS) refusals.delete(refusalId)
    if (ctx === undefined || now() - ctx.at > REFUSAL_TTL_MS || sessionId === undefined || ctx.sessionId !== sessionId) {
      throw new ApprovalError("refusal_unknown", "no such refusal for this session: make the call again to get a new one")
    }
    if (ctx.exception === "none") throw new ApprovalError("exception_closed", "this rule admits no exception (exception: none)")
    const steps: ResponderStepRecord[] = ctx.exception
    return {
      target: ctx.target, payload: ctx.payload,
      title: `Exception: ${ctx.target}`.slice(0, 200),
      preview: { summary: `Let one call of ${ctx.target} through${ctx.rule !== undefined ? `, which rule ${ctx.rule} refuses` : ""}.`, target: ctx.target, ...(ctx.rule !== undefined ? { rule: ctx.rule } : {}) },
      facts: { attested: true, source: { type: "host", id: "call-gate", verified: true }, control: "host", responders: steps },
      intake: {
        operationId: ctx.operationId, reuse: true, enforceRefusal: true, exception: { rule: ctx.rule ?? "unknown" },
        ...(ctx.subjects.length > 0 ? { subjects: ctx.subjects } : {}),
        ...(ctx.ruleIds.length > 0 ? { policyRuleIds: ctx.ruleIds } : {}),
      },
    }
  }

  return {
    check, exception,
    hold: async (call, g, opts) => (deps.engine === undefined ? { allow: false, reason: `${call.target} requires an approval but this daemon has no approvals engine; nothing was run.` } : holdForApproval(deps.engine, call, g, opts)),
    consume: (id, sessionId, payload) => {
      if (deps.consume === undefined) throw new Error("no approvals engine to use this approval")
      deps.consume(id, sessionId, payload)
    },
  }
}
