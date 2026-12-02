import { describe, expect, it } from "vitest"
import { build } from "esbuild"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const entry = join(dirname(fileURLToPath(import.meta.url)), "..", "core.ts")

describe("./core is browser-safe", () => {
  it("bundles with platform browser and contains no node: import", async () => {
    const res = await build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: "browser",
      format: "esm",
      logLevel: "silent",
      metafile: true,
    })
    const text = res.outputFiles[0]!.text
    expect(text).not.toMatch(/node:/)
    expect(text).not.toMatch(/gray-matter/)
    const inputs = Object.keys(res.metafile.inputs)
    expect(inputs.some(i => /decision-policy|decision-evidence|[\\/]decision\.ts$/.test(i))).toBe(false)
  })
})
