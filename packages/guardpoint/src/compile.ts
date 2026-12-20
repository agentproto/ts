/**
 * Compile a loaded rules pack into an AIP-65 decision spec: one rules judge
 * for the structural rules (their `when` over the signal evidence) and one for
 * the semantic rules (a threshold over the signals named in `fires.signals`).
 * Only enforce rules can decide the ladder. Observation modes retain rule metadata.
 */

import {
  createRulesJudge,
  type ChoiceQuestion,
  type DecisionSpec,
  type JudgeRule,
  type RulesJudge,
} from "@agentproto/decision"
import type { AbstainPolicy, Disposition } from "./dispositions.js"
import type { LoadedRule, Mode, RulesPack } from "./pack.js"

export interface CompiledRule {
  id: string
  version: string
  family: "structural" | "semantic"
  mode: Mode
  dispositions: Disposition[]
  onAbstain: AbstainPolicy
  correction?: string
  firesMin?: number
}

export interface CompiledPack {
  spec: DecisionSpec
  structural: RulesJudge
  semantic: RulesJudge
  rules: CompiledRule[]
  digest: string
}

const DEFAULT_INSTRUCTIONS = "Does the turn pass, or must a fault be corrected?"

const DEFAULT_QUESTION: ChoiceQuestion = {
  form: "choice",
  instructions: DEFAULT_INSTRUCTIONS,
  options: {
    ok: "la reponse peut partir",
    fault: "une faute est a corriger",
  },
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function questionFor(raw: unknown): ChoiceQuestion {
  if (!isRecord(raw) || raw.form !== "choice" || !isRecord(raw.options)) return DEFAULT_QUESTION
  const keys = Object.keys(raw.options)
  if (keys.length !== 2 || !keys.includes("ok") || !keys.includes("fault")) return DEFAULT_QUESTION
  const ok = raw.options.ok
  const fault = raw.options.fault
  if (typeof ok !== "string" || typeof fault !== "string") return DEFAULT_QUESTION
  return {
    form: "choice",
    instructions: typeof raw.instructions === "string" ? raw.instructions : DEFAULT_INSTRUCTIONS,
    options: { ok, fault },
  }
}

function modeOf(pack: RulesPack, id: string): Mode {
  return pack.manifest.modes?.[id] ?? "enforce"
}

function activeRules(pack: RulesPack): Array<{ rule: LoadedRule; mode: Mode }> {
  const out: Array<{ rule: LoadedRule; mode: Mode }> = []
  for (const rule of pack.rules) {
    const mode = modeOf(pack, rule.id)
    if (mode === "off") continue
    out.push({ rule, mode })
  }
  return out
}

export function semanticSignalKey(id: string): string {
  return id.replace(/%/g, "%25").replace(/\./g, "%2E")
}

export function compilePack(pack: RulesPack, digest: string): CompiledPack {
  const manifest = pack.manifest
  const active = activeRules(pack)
  const identity = { id: manifest.id, version: manifest.version, digest }

  const structuralRules: JudgeRule[] = []
  const semanticRules: JudgeRule[] = []
  const rules: CompiledRule[] = []

  for (const { rule, mode } of active) {
    if (mode === "enforce" && rule.family === "structural" && rule.when !== undefined) {
      structuralRules.push({
        id: rule.id,
        version: rule.version,
        family: rule.family,
        when: rule.when,
        choose: rule.outcome ?? "fault",
      })
    }
    if (mode === "enforce" && rule.family === "semantic" && rule.fires !== undefined) {
      semanticRules.push({
        id: rule.id,
        version: rule.version,
        family: rule.family,
        when: { field: `signals.${semanticSignalKey(rule.id)}`, gte: rule.fires.min },
        choose: rule.outcome ?? "fault",
      })
    }
    const compiled: CompiledRule = {
      id: rule.id,
      version: rule.version,
      family: rule.family,
      mode,
      dispositions: rule.dispositions ?? [],
      onAbstain: rule.on_abstain ?? "pass-counted",
    }
    if (rule.correction !== undefined) compiled.correction = rule.correction
    if (rule.family === "semantic" && rule.fires !== undefined) compiled.firesMin = rule.fires.min
    rules.push(compiled)
  }

  const spec: DecisionSpec = {
    id: manifest.id,
    version: manifest.version,
    question: questionFor(manifest.question),
    rungs: [
      { name: "structural", judge: "structural" },
      { name: "semantic", judge: "semantic" },
    ],
    ...(manifest.budget !== undefined ? { budget: manifest.budget } : {}),
  }

  return {
    spec,
    structural: createRulesJudge({ id: `${manifest.id}:structural`, rules: structuralRules, ...(digest ? { pack: identity } : {}) }),
    semantic: createRulesJudge({ id: `${manifest.id}:semantic`, rules: semanticRules, ...(digest ? { pack: identity } : {}) }),
    rules,
    digest,
  }
}
