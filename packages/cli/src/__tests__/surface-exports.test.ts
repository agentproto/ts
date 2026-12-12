/**
 * The cli subpaths that re-export runtime entry points (and the decision
 * primitive) must expose the same values as their source, and each one must
 * be declared in package.json `exports` and listed in the tsup.surface.config.ts entries,
 * or a consumer importing `@agentproto/cli/<name>` gets nothing.
 */
import { readFileSync } from "node:fs"

import { describe, expect, it } from "vitest"

import { SURFACE_ENTRIES } from "../surface/entries.js"

const pkg = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as { exports: Record<string, unknown> }

type Mod = Record<string, unknown>
type Loader = () => Promise<Mod>

// [cli surface module, runtime source module] per subpath.
const RUNTIME_PAIRS: Record<string, [Loader, Loader]> = {
  "daemon-tool-names": [
    () => import("../surface/daemon-tool-names.js"),
    () => import("@agentproto/runtime/daemon-tool-names"),
  ],
  "cloudflare-tunnel-engine": [
    () => import("../surface/cloudflare-tunnel-engine.js"),
    () => import("@agentproto/runtime/cloudflare-tunnel-engine"),
  ],
  "app-install-offline": [
    () => import("../surface/app-install-offline.js"),
    () => import("@agentproto/runtime/app-install-offline"),
  ],
  "app-data-plan": [
    () => import("../surface/app-data-plan.js"),
    () => import("@agentproto/runtime/app-data-plan"),
  ],
}
const RUNTIME_SUBPATHS = Object.keys(RUNTIME_PAIRS)

describe("cli surface subpaths", () => {
  it.each(RUNTIME_SUBPATHS)(
    "%s re-exports every runtime value",
    async (name) => {
      const [loadSurface, loadRuntime] = RUNTIME_PAIRS[name]!
      const surface = await loadSurface()
      const runtime = await loadRuntime()
      expect(Object.keys(runtime).length).toBeGreaterThan(0)
      expect(Object.keys(surface).sort()).toEqual(Object.keys(runtime).sort())
      for (const key of Object.keys(runtime)) {
        expect(surface[key]).toBe(runtime[key])
      }
    },
  )

  it("decision exposes decide and parseDecisionPolicy", async () => {
    const surface = await import("../surface/decision.js")
    const decision = await import("@agentproto/decision")
    expect(surface.decide).toBe(decision.decide)
    expect(surface.parseDecisionPolicy).toBe(decision.parseDecisionPolicy)
  })

  it("every built entry is covered above", () => {
    expect(Object.keys(SURFACE_ENTRIES).sort()).toEqual(
      [...RUNTIME_SUBPATHS, "decision"].sort(),
    )
  })

  it.each([...RUNTIME_SUBPATHS, "decision"])(
    "%s is declared in package.json and built",
    (name) => {
      expect(pkg.exports[`./${name}`]).toEqual({
        types: `./dist/${name}.d.ts`,
        import: `./dist/${name}.mjs`,
        default: `./dist/${name}.mjs`,
      })
      expect(SURFACE_ENTRIES[name as keyof typeof SURFACE_ENTRIES]).toBe(
        `src/surface/${name}.ts`,
      )
    },
  )
})
