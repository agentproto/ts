/**
 * tsup's `treeshake` option re-bundles every output with Rollup after esbuild
 * has already tree-shaken it. The runtime has over 40 entries, several of which
 * bundle most of the package, so that second pass multiplied the JS build's
 * heap and time for a size gain of about 3%. The build must keep it off.
 */
import { join } from "node:path"
import { expect, it } from "vitest"

it("tsup.config.ts skips the Rollup tree-shaking pass", async () => {
  // Imported by a computed path so the type-check of the package does not pull
  // the build config into its program.
  const configPath = join(import.meta.dirname, "..", "..", "tsup.config.ts")
  const config = ((await import(configPath)) as { default: { treeshake?: unknown } }).default
  expect(config.treeshake).toBe(false)
})
