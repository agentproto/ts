import { describe, expect, it } from "vitest"
import { chooseVariant, decideUpdate, parseModelManifest, rollbackTarget } from "../manifest"

const h = (c: string) => c.repeat(64)
const v = (c: string, q = "q4") => ({
  address: `https://models.example/${c}`,
  sha256: h(c),
  sizeBytes: 1000,
  quantization: q,
  outputContractVersion: "1",
})
const manifest = () =>
  parseModelManifest({
    alias: "chat-small",
    current: { version: "2", formats: { gguf: v("a"), mlx: v("b", "4bit") } },
    previous: { version: "1", formats: { gguf: v("c") } },
  })

describe("manifest schema", () => {
  it("parses a valid manifest", () => expect(manifest().alias).toBe("chat-small"))
  it("rejects a bad sha256", () => {
    expect(() =>
      parseModelManifest({ alias: "x", current: { version: "1", formats: { gguf: { ...v("a"), sha256: "zz" } } } }),
    ).toThrow()
  })
  it("rejects a version without any format", () => {
    expect(() => parseModelManifest({ alias: "x", current: { version: "1", formats: {} } })).toThrow()
  })
  it("rejects previous equal to current", () => {
    expect(() =>
      parseModelManifest({
        alias: "x",
        current: { version: "1", formats: { gguf: v("a") } },
        previous: { version: "1", formats: { gguf: v("b") } },
      }),
    ).toThrow()
  })
})

describe("chooseVariant", () => {
  it("prefers mlx on Apple Silicon", () => {
    expect(chooseVariant(manifest().current, { appleSilicon: true })?.format).toBe("mlx")
  })
  it("falls back to gguf on Apple Silicon without mlx", () => {
    expect(chooseVariant(manifest().previous!, { appleSilicon: true })?.format).toBe("gguf")
  })
  it("prefers gguf elsewhere", () => {
    expect(chooseVariant(manifest().current, { appleSilicon: false })?.format).toBe("gguf")
  })
  it("respects supported formats", () => {
    expect(chooseVariant(manifest().current, { appleSilicon: true, supportedFormats: ["safetensors"] })).toBeUndefined()
  })
})

describe("decideUpdate", () => {
  const dev = { appleSilicon: false }
  it("installs when nothing is installed", () => {
    expect(decideUpdate(manifest(), dev, undefined)).toEqual({ action: "install", reason: "not_installed" })
  })
  it("updates on a new version", () => {
    expect(decideUpdate(manifest(), dev, { version: "1", sha256: h("c") })).toEqual({
      action: "update",
      reason: "new_version",
    })
  })
  it("updates on a changed fingerprint at the same version", () => {
    expect(decideUpdate(manifest(), dev, { version: "2", sha256: h("f") })).toEqual({
      action: "update",
      reason: "fingerprint_changed",
    })
  })
  it("does nothing when up to date", () => {
    expect(decideUpdate(manifest(), dev, { version: "2", sha256: h("a") }).action).toBe("none")
  })
  it("refuses when no variant is usable", () => {
    expect(decideUpdate(manifest(), { appleSilicon: false, supportedFormats: ["safetensors"] }, undefined).action).toBe(
      "refuse",
    )
  })
})

describe("rollbackTarget", () => {
  it("returns the previous version's variant", () => {
    expect(rollbackTarget(manifest(), { appleSilicon: true })?.version).toBe("1")
  })
  it("is undefined without a previous version", () => {
    const m = parseModelManifest({ alias: "x", current: { version: "1", formats: { gguf: v("a") } } })
    expect(rollbackTarget(m, { appleSilicon: false })).toBeUndefined()
  })
})
