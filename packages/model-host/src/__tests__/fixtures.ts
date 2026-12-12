import type { QualificationKey, Target } from "../target"
import type { ModelRegistryEntry, AdapterSpec } from "../registry"
import type { CreditFactorConfig, PlacementRule, PlacementContext } from "../placement"

export const KEY: QualificationKey = { baseId: "qwen3.5-27b", quantization: "fp8", image: "serve:c" }

export function target(over: Partial<Target> & { id: string }): Target {
  return {
    provider: "prov-a",
    reserve: "r1",
    flavor: "l40s",
    gpuMemoryGb: 48,
    jurisdiction: "france",
    euCompany: true,
    catalogEurPerHour: 1.55,
    creditEligible: true,
    autoStop: { kind: "scale_to_zero", seconds: 600 },
    capabilities: { hotLora: true, maxLoraRank: 32, quantizations: ["bf16", "fp8"], toolCalling: true },
    measured: { coldStartSeconds: 252, typicalQueueSeconds: 300 },
    qualified: [KEY],
    ...over,
  }
}

export const L40S = target({ id: "a-l40s" })
export const H100 = target({ id: "a-h100", flavor: "h100", gpuMemoryGb: 80, catalogEurPerHour: 3.1 })
export const H100_R2 = target({ id: "a-h100-r2", reserve: "r2", flavor: "h100", gpuMemoryGb: 80, catalogEurPerHour: 3.1 })
export const CARD = target({
  id: "card-h100",
  provider: "prov-b",
  jurisdiction: "other",
  euCompany: false,
  catalogEurPerHour: 2.9,
  creditEligible: false,
})

export const CREDIT: CreditFactorConfig = {
  base: 0.15,
  creditThresholdEur: 2000,
  rampStartMs: Date.UTC(2027, 8, 7),
  rampEndMs: Date.UTC(2027, 11, 7),
}

export const RULE: PlacementRule = { dataLocation: "any", queueTimeoutSeconds: 1800, dataClass: "open" }

export function ctx(over: Partial<PlacementContext> = {}): PlacementContext {
  return { nowMs: Date.UTC(2026, 11, 10), creditEur: 5000, credit: CREDIT, qualification: KEY, ...over }
}

export const QWEN35: ModelRegistryEntry = {
  id: "qwen3.5-27b",
  family: "qwen",
  architecture: "hybrid_linear",
  totalParamsB: 27,
  activeParamsB: 27,
  variants: [{ address: "store://models/qwen3.5-27b-fp8", fingerprint: "sha256:aaaa", quantization: "fp8" }],
  evaluation: { status: "tested", usages: ["writing", "conversation"] },
  dataClass: "open",
}

export const QWEN3_14B: ModelRegistryEntry = {
  id: "qwen3-14b",
  family: "qwen",
  architecture: "dense",
  totalParamsB: 14,
  activeParamsB: 14,
  variants: [{ address: "store://models/qwen3-14b", fingerprint: "sha256:bbbb", quantization: "bf16" }],
  evaluation: { status: "qualified" },
  dataClass: "open",
}

/** A future base entered before it is served: no variant yet, claims are unverified. */
export const THINKINGCAP: ModelRegistryEntry = {
  id: "thinkingcap-qwen4-35b-a3b",
  family: "qwen",
  architecture: "moe",
  totalParamsB: 35,
  activeParamsB: 3,
  variants: [],
  evaluation: {
    status: "to_test",
    source: "flagged 2026-12-10, not yet verified",
    usages: ["agentic"],
    metrics: { claimed_output_tokens_delta_pct: -26, claimed_cost_per_task_delta_pct: -25 },
    notes: "Vendor claims; to be re-measured on our agentic evals before any qualification.",
  },
  dataClass: "open",
}

export const ADAPTER_35: AdapterSpec = {
  id: "style-adapter-35",
  baseId: "qwen3.5-27b",
  rank: 16,
  touchesEmbeddings: false,
  targetModules: ["q_proj", "v_proj", "up_proj"],
  dataClass: "restricted",
}

export const ADAPTER_14: AdapterSpec = { ...ADAPTER_35, id: "style-adapter-14", baseId: "qwen3-14b", dataClass: "internal" }
