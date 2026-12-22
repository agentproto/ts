/**
 * tsup's `treeshake` option re-bundles every output with Rollup after esbuild
 * has already tree-shaken it. Several cli entries inline the whole runtime, so
 * that second pass pushed the build past Node's default 2 GB heap on CI. Both
 * build passes (tsup.config.ts and tsup.surface.config.ts) must keep it off.
 */
import { join } from "node:path"
import { describe, expect, it } from "vitest"

describe("cli build configs", () => {
  it.each(["tsup.config.ts", "tsup.surface.config.ts"])("%s skips the Rollup tree-shaking pass", async file => {
    // Imported by a computed path so the type-check of the package does not
    // pull the build config into its program.
    const configPath = join(import.meta.dirname, "..", "..", file)
    const config = ((await import(configPath)) as { default: { treeshake?: unknown } }).default
    expect(config.treeshake).toBe(false)
  })
})
