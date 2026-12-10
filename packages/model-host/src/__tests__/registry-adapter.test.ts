import { describe, expect, it } from "vitest"
import { ModelRegistry, RegistryError, adapterHasEffect, adapterPortability, mergedDataClass, validateEntry } from "../index"
import { ADAPTER_14, ADAPTER_35, L40S, QWEN35, QWEN3_14B, THINKINGCAP, target } from "./fixtures"

describe("model registry", () => {
  const reg = () => new ModelRegistry().add(QWEN35).add(QWEN3_14B).add(THINKINGCAP)

  it("holds served and unserved entries; a future base is plannable before it is served", () => {
    const r = reg()
    expect(r.get("thinkingcap-qwen4-35b-a3b")?.architecture).toBe("moe")
    expect(r.unserved().map(e => e.id)).toEqual(["thinkingcap-qwen4-35b-a3b"])
    expect(r.list({ status: "to_test" })).toHaveLength(1)
    expect(r.list({ architecture: "hybrid_linear" }).map(e => e.id)).toEqual(["qwen3.5-27b"])
  })
  it("keeps unverified evaluation claims as such", () => {
    const e = reg().get("thinkingcap-qwen4-35b-a3b")!
    expect(e.evaluation.metrics?.claimed_output_tokens_delta_pct).toBe(-26)
    expect(e.evaluation.notes).toMatch(/claims/i)
  })
  it("finds the weight variant by quantization", () => {
    expect(reg().variant("qwen3.5-27b", "fp8")?.fingerprint).toBe("sha256:aaaa")
    expect(reg().variant("qwen3.5-27b", "bf16")).toBeUndefined()
  })
  it("rejects duplicates and inconsistent entries", () => {
    expect(() => reg().add(QWEN35)).toThrow(RegistryError)
    expect(() => validateEntry({ ...QWEN3_14B, activeParamsB: 3 })).toThrow(/dense/)
    expect(() => validateEntry({ ...THINKINGCAP, activeParamsB: 99 })).toThrow(/active/)
    expect(() => validateEntry({ ...QWEN3_14B, variants: [] })).toThrow(/qualified/)
    expect(() => validateEntry({ ...QWEN3_14B, id: "" })).toThrow(/id/)
  })
  it("a merged artifact inherits the stricter data class", () => {
    expect(mergedDataClass(QWEN35, ADAPTER_35)).toBe("restricted")
    expect(mergedDataClass(QWEN3_14B, ADAPTER_14)).toBe("internal")
  })
})

describe("adapter portability", () => {
  const opts = { quantization: "fp8" as const, stack: "serve:c" }

  it("dense base, capable target: hot", () => {
    const v = adapterPortability(QWEN3_14B, ADAPTER_14, L40S, { ...opts, quantization: "bf16" })
    expect(v).toEqual({ mode: "hot", reasons: [] })
  })
  it("hybrid base: merged (blue/green) unless verified effective on that stack", () => {
    const v = adapterPortability(QWEN35, ADAPTER_35, L40S, opts)
    expect(v.mode).toBe("merged")
    expect(v.reasons.join(" ")).toMatch(/no numeric effect/)
    const ok = adapterPortability(QWEN35, { ...ADAPTER_35, verifiedEffectiveOn: ["serve:c"] }, L40S, opts)
    expect(ok.mode).toBe("hot")
  })
  it("moe base: merged", () => {
    const moe = { ...QWEN3_14B, architecture: "moe" as const, totalParamsB: 35, activeParamsB: 3 }
    expect(adapterPortability(moe, ADAPTER_14, L40S, { ...opts, quantization: "bf16" }).mode).toBe("merged")
  })
  it("rank over the target max, embedding layers, multi-lora on fp8, no runtime loading: merged with reasons", () => {
    const t = target({ id: "x", capabilities: { hotLora: true, maxLoraRank: 8, quantizations: ["fp8", "bf16"], toolCalling: true } })
    const v = adapterPortability(QWEN3_14B, { ...ADAPTER_14, rank: 16, touchesEmbeddings: true }, t, { ...opts, hotAdapterCount: 3 })
    expect(v.mode).toBe("merged")
    expect(v.reasons).toHaveLength(3)
    const noHot = target({ id: "y", capabilities: { hotLora: false, quantizations: ["bf16"], toolCalling: true } })
    expect(adapterPortability(QWEN3_14B, ADAPTER_14, noHot, { ...opts, quantization: "bf16" }).mode).toBe("merged")
  })
  it("impossible: wrong base, or quantization not served", () => {
    expect(adapterPortability(QWEN3_14B, ADAPTER_35, L40S, opts).mode).toBe("impossible")
    expect(adapterPortability(QWEN3_14B, ADAPTER_14, L40S, { ...opts, quantization: "int4" }).mode).toBe("impossible")
  })
})

describe("adapterHasEffect (the qualification test for a hot adapter)", () => {
  it("identical logprobs = numeric no-op (measured on the hybrid base)", () => {
    const base = [-0.9255, -0.0049, -0.3438, -0.4615]
    expect(adapterHasEffect(base, [...base])).toBe(false)
  })
  it("any shift beyond epsilon = effective", () => {
    expect(adapterHasEffect([-0.9, -0.1], [-0.9, -0.2])).toBe(true)
    expect(adapterHasEffect([-0.9, -0.1], [-0.90001, -0.10001])).toBe(false)
  })
  it("refuses unequal or empty inputs", () => {
    expect(() => adapterHasEffect([], [])).toThrow(RangeError)
    expect(() => adapterHasEffect([1], [1, 2])).toThrow(RangeError)
  })
})
