import { describe, it, expect } from "vitest"
import { planConvert, verifyNoArbitrage, type RateResolver } from "../convert.js"
import type { AssetDeclaration, ConvertEdge } from "../asset.js"
import { canonical } from "../restriction-lattice.js"

const POINTS: AssetDeclaration = {
  ref: "ACME_POINTS",
  name: "Acme Points",
  symbol: "GPT",
  decimals: 0,
  standard: "internal",
  ruleSet: {
    settleOut: false,
    spendableOn: [],
    transfer: "none",
    convertEdges: [
      { to: "ACME_CREDITS", rate: { kind: "fixed", ratio: "1" }, addsRestriction: ["from-points"] },
    ],
  },
}

const CREDIT: AssetDeclaration = {
  ref: "ACME_CREDITS",
  name: "Acme Credits",
  symbol: "GCR",
  decimals: 2,
  standard: "internal",
  ruleSet: { settleOut: false, spendableOn: ["*"], transfer: "internal", convertEdges: [] },
}

const fixedResolver: RateResolver = edge =>
  edge.rate.kind === "fixed" ? edge.rate.ratio : 1

describe("convert — inter-asset edge", () => {
  it("scales across decimals and accumulates restriction at the meet", () => {
    const edge = POINTS.ruleSet.convertEdges[0]!
    const delta = planConvert({
      fromAsset: POINTS,
      toAsset: CREDIT,
      edge,
      amount: 200, // 200 points (decimals 0)
      sourceRestriction: canonical(["loyalty"]),
      majorRate: 1, // 1 point major = 1 credit major
    })
    expect(delta.outAmount).toBe(200)
    expect(delta.inAmount).toBe(20000) // 200.00 credits in centicredits
    expect(delta.inRestriction).toEqual(["from-points", "loyalty"])
  })

  it("floors the exact fixed ratio after scaling minor units", () => {
    const delta = planConvert({
      fromAsset: POINTS,
      toAsset: CREDIT,
      edge: { to: CREDIT.ref, rate: { kind: "fixed", ratio: "0.2899999999999999999" } },
      amount: 1,
      sourceRestriction: canonical([]),
    })
    expect(delta.inAmount).toBe(28)
  })

  it("enforces a windowed cap when declared on the edge", () => {
    const edge: ConvertEdge = {
      to: "ACME_CREDITS",
      rate: { kind: "fixed", ratio: "1" },
      addsRestriction: ["from-points"],
      cap: { amount: 500, windowSec: 3600 },
    }
    const base = {
      fromAsset: POINTS,
      toAsset: CREDIT,
      edge,
      sourceRestriction: canonical([]),
      majorRate: 1,
    }
    expect(planConvert({ ...base, amount: 200, consumedInWindow: 300 }).inAmount).toBe(20000)
    expect(() => planConvert({ ...base, amount: 201, consumedInWindow: 300 })).toThrow(/convert cap exceeded/)
    expect(() => planConvert({ ...base, amount: 1, consumedInWindow: 500 })).toThrow(/convert cap exceeded/)
  })

  it("requires consumedInWindow when the edge declares a cap", () => {
    const edge: ConvertEdge = {
      to: "ACME_CREDITS",
      rate: { kind: "fixed", ratio: "1" },
      cap: { amount: 500, windowSec: 3600 },
    }
    expect(() =>
      planConvert({
        fromAsset: POINTS,
        toAsset: CREDIT,
        edge,
        amount: 1,
        sourceRestriction: canonical([]),
        majorRate: 1,
      }),
    ).toThrow(/convert cap requires consumedInWindow/)
  })
})

describe("verifyNoArbitrage", () => {
  const mkPair = (aToB: number, bToA: number): AssetDeclaration[] => {
    const A: AssetDeclaration = {
      ref: "ASSET_A",
      name: "A",
      symbol: "A",
      decimals: 2,
      standard: "internal",
      ruleSet: {
        settleOut: false,
        spendableOn: ["*"],
        transfer: "internal",
        convertEdges: [{ to: "ASSET_B", rate: { kind: "fixed", ratio: String(aToB) } } as ConvertEdge],
      },
    }
    const B: AssetDeclaration = {
      ref: "ASSET_B",
      name: "B",
      symbol: "B",
      decimals: 2,
      standard: "internal",
      ruleSet: {
        settleOut: false,
        spendableOn: ["*"],
        transfer: "internal",
        convertEdges: [{ to: "ASSET_A", rate: { kind: "fixed", ratio: String(bToA) } } as ConvertEdge],
      },
    }
    return [A, B]
  }

  it("passes a value-preserving round trip (product == 1)", () => {
    const res = verifyNoArbitrage(mkPair(0.5, 2.0), fixedResolver)
    expect(res.ok).toBe(true)
  })

  it("flags a profitable cycle (product > 1)", () => {
    const res = verifyNoArbitrage(mkPair(0.5, 2.5), fixedResolver)
    expect(res.ok).toBe(false)
    expect(res.cycle).toBeDefined()
    expect(res.cycle!.length).toBeGreaterThan(0)
  })

  it("passes a single non-cyclic edge (points→credit, no way back)", () => {
    const res = verifyNoArbitrage([POINTS, CREDIT], fixedResolver)
    expect(res.ok).toBe(true)
  })
})
