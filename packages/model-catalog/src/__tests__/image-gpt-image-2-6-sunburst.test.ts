import { describe, expect, it } from "vitest"

import {
  AGENT_EDITABLE_MODEL_IDS,
  AGENT_GENERATIVE_MODEL_IDS,
  AGENT_IMAGE_MODEL_IDS,
  IMAGE_MODEL_CATALOG,
  OPENROUTER_IMAGE_PRICING,
  generateImageModelTable,
  type ImageModelDefinition,
} from "../image/index.js"
import { getModel, isAgentVisible, listModels } from "../registry/index.js"

const ID = "gpt-image-2.6-sunburst"

function entry(): ImageModelDefinition {
  const def = IMAGE_MODEL_CATALOG[ID]
  if (!def) throw new Error(`${ID} is missing from IMAGE_MODEL_CATALOG`)
  return def
}

describe("image catalog: gpt-image-2.6-sunburst", () => {
  it("is an OpenRouter-served entry with the route id", () => {
    const def = entry()
    expect(def.id).toBe(ID)
    expect(def.provider).toBe("openrouter")
    expect(def.providerId).toBe("openai/gpt-image-2.6-sunburst")
    // The generated price table is rewritten by catalog-sync: only check the
    // unit when the route is still listed there.
    const price = OPENROUTER_IMAGE_PRICING[def.providerId]
    if (price) expect(price.unit).toBe("per_token")
  })

  it("accepts up to 16 reference images under the real request field", () => {
    const def = entry()
    expect(def.referenceImages.fieldName).toBe("input_references")
    expect(def.referenceImages.supported).toBe(true)
    expect(def.referenceImages.maxCount).toBe(16)
    expect(def.referenceImages.singular).toBe(false)
  })

  it("lists real ratios only and a default that is one of them", () => {
    const def = entry()
    expect(def.aspectRatio.supported).not.toContain("auto")
    expect(def.aspectRatio.supported).toContain(def.aspectRatio.default)
  })

  it("is not agent-visible, so default lists leave it out", () => {
    const def = entry()
    expect(def.agentVisible).toBe(false)
    expect(AGENT_IMAGE_MODEL_IDS).not.toContain(ID)
    expect(AGENT_GENERATIVE_MODEL_IDS).not.toContain(ID)
    expect(AGENT_EDITABLE_MODEL_IDS).not.toContain(ID)
    expect(generateImageModelTable()).not.toContain(ID)
    expect(isAgentVisible(ID)).toBe(false)
    const visible = listModels({ kind: "image", agentVisibleOnly: true })
    expect(visible.some(m => m.id === ID)).toBe(false)
  })

  it("still resolves when asked for explicitly", () => {
    expect(getModel(ID)?.kind).toBe("image")
    expect(listModels({ kind: "image" }).some(m => m.id === ID)).toBe(true)
  })
})
