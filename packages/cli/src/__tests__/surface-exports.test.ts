/**
 * The cli subpaths that re-export runtime entry points (and the decision
 * primitive) must expose the same values as their source, and each one must
 * be declared in package.json `exports` and listed in the tsup.surface.config.ts entries,
 * or a consumer importing `@agentproto/cli/<name>` gets nothing.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import { describe, expect, it } from "vitest"

import {
  allowedTypeImports,
  declarationSpecifiers,
  emitSurfaceTypes,
  packageName,
  relativeDeclaration,
} from "../../scripts/emit-surface-types.mjs"
import { SURFACE_ENTRIES } from "../surface/entries.js"

const pkg = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
) as {
  exports: Record<string, unknown>
  dependencies: Record<string, string>
  peerDependencies?: Record<string, string>
}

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

  it("declarationSpecifiers reads statements, not comments", () => {
    const text = [
      "/**",
      ' * import nope from "comment-only"',
      " */",
      'import { a } from "./a.js"',
      "export {",
      "  b,",
      "  type C,",
      '} from "@scope/pkg/sub"',
      'import "side-effect"',
      'export * from "./star.mjs"',
      'declare const s: "not-a-specifier"',
    ].join("\n")
    expect(declarationSpecifiers(text)).toEqual([
      "./a.js",
      "@scope/pkg/sub",
      "side-effect",
      "./star.mjs",
    ])
  })

  it("emitted declarations import nothing a consumer can't resolve", async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), "cli-surface-types-"))
    try {
      const { files } = await emitSurfaceTypes({ outDir })
      const allowed = allowedTypeImports(pkg)
      for (const name of Object.keys(SURFACE_ENTRIES)) {
        expect(files).toContain(`${name}.d.ts`)
      }
      for (const file of files) {
        const from = path.join(outDir, file)
        for (const spec of declarationSpecifiers(readFileSync(from, "utf8"))) {
          if (spec.startsWith(".")) {
            // Throws when no declaration file exists for the import.
            const target = relativeDeclaration(from, spec)
            expect(target.startsWith(outDir), `${file} -> ${spec}`).toBe(true)
          } else {
            expect(
              [...allowed],
              `${file} imports ${spec}`,
            ).toContain(packageName(spec))
          }
        }
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})
