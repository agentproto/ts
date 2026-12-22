import { describe, expect, it } from "vitest"
import { listModels } from "@agentproto/model-catalog"
import { inModelList } from "@agentproto/model-catalog/lists"
import {
  formatModelRef,
  listRouterLlmRoutes,
} from "@agentproto/model-catalog/route-identity"
import { seedModelListSource, ZERO_COST_LIST_ID } from "../model-list-store.js"

/**
 * The old runtime predicate, copied verbatim from origin/main
 * (`turn-retry-policy.ts`, `isOpencodeFreeModel`) as the comparison fixture.
 */
function oldIsOpencodeFreeModel(model: string): boolean {
  const id = (model.split("@")[0] ?? model).split("/").pop()?.toLowerCase() ?? ""
  return id === "big-pickle" || id.endsWith("-free")
}

const ROUTERS = ["openrouter", "requesty", "huggingface", "opencode", "opencode-go"] as const

type CatalogPricing = {
  inputPer1M: number
  outputPer1M: number
  variablePricing?: boolean
}

function isZeroPriced(pricing: CatalogPricing | undefined): boolean {
  return (
    pricing !== undefined &&
    pricing.variablePricing !== true &&
    pricing.inputPer1M === 0 &&
    pricing.outputPer1M === 0
  )
}

function catalogPricing(): Map<string, CatalogPricing | undefined> {
  const all = new Map<string, CatalogPricing | undefined>()
  for (const model of listModels({ kind: "llm" })) {
    all.set(model.id, model.kind === "llm" ? model.pricing : undefined)
  }
  for (const router of ROUTERS) {
    for (const route of listRouterLlmRoutes(router)) {
      const id = formatModelRef(route.ref)
      if (!all.has(id)) all.set(id, route.pricing)
    }
  }
  return all
}

const source = seedModelListSource()

describe("zero-cost list equivalence with the old free predicate", () => {
  it("classifies every catalog LLM id the same way, except zero-priced ids with no -free suffix", () => {
    const all = catalogPricing()
    const regressions: string[] = []
    const unexplained: string[] = []
    const differences: string[] = []

    for (const [id, pricing] of all) {
      const oldVerdict = oldIsOpencodeFreeModel(id)
      const newVerdict = inModelList(id, ZERO_COST_LIST_ID, source)
      if (oldVerdict === newVerdict) continue
      differences.push(id)
      const zero = isZeroPriced(pricing)
      // A model that used to be free must never stop being zero-cost.
      if (oldVerdict && !zero) regressions.push(id)
      // Every new inclusion must be a zero-priced catalog entry. This adapts
      // to catalog regeneration instead of hardcoding today's ids.
      if (!oldVerdict && !zero) unexplained.push(id)
    }

    expect(regressions).toEqual([])
    expect(unexplained).toEqual([])
    for (const id of differences) {
      expect(isZeroPriced(all.get(id)), id).toBe(true)
    }
  })

  it("resolves the bare and @route-suffixed forms the same as the old predicate", () => {
    // Forms are built from ids found in the live catalog, not pinned ids: an
    // upstream sync retires ids (glm-5.3-flash-free vanished on 2026-11-20).
    const catalogIds = [...catalogPricing().keys()]
    const freeId = catalogIds.find(id => oldIsOpencodeFreeModel(id))
    expect(freeId, "the catalog has at least one old-predicate free id").toBeDefined()
    const unrouted = freeId!.split("@")[0]!
    const bare = unrouted.split("/").pop()!
    const forms = [bare, freeId!]
    // Only add an @route form when the id does not already carry one.
    if (unrouted === freeId) forms.push(`${unrouted}@opencode`)
    // And a paid id, so the negative side is covered too.
    const paid = catalogIds.find(id => !oldIsOpencodeFreeModel(id) && catalogPricing().get(id)?.inputPer1M)
    if (paid) forms.push(paid)
    for (const form of forms) {
      expect(inModelList(form, ZERO_COST_LIST_ID, source), form).toBe(
        oldIsOpencodeFreeModel(form),
      )
    }
  })

  // Picked from the live catalog instead of a pinned id: a pinned zero-priced
  // router route (it was a huggingface one) disappears on the next upstream
  // sync. When no such id exists the premise is empty, so the case is skipped
  // — the first test above still proves the equivalence over every id.
  const zeroPricedWithoutSuffix = [...catalogPricing()].find(
    ([id, pricing]) => isZeroPriced(pricing) && !oldIsOpencodeFreeModel(id),
  )?.[0]

  it.skipIf(zeroPricedWithoutSuffix === undefined)(
    "a zero-priced id without the suffix is now in the list, and fails the old predicate",
    () => {
      const id = zeroPricedWithoutSuffix!
      expect(oldIsOpencodeFreeModel(id)).toBe(false)
      expect(inModelList(id, ZERO_COST_LIST_ID, source)).toBe(true)
    },
  )
})
