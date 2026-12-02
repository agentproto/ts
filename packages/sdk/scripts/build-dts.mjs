#!/usr/bin/env node
/**
 * Bundle the SDK's type declarations, inlining every @agentproto/* type.
 *
 * Not tsup's `dts.resolve`: its resolver (the `resolve` package) ignores
 * package.json `exports`, so every subpath import (`@agentproto/acp/client`,
 * `@agentproto/secrets/identity`, ...) is left as an import of an internal
 * package, including the ones that come transitively from another package's
 * declarations. rollup-plugin-dts resolves through TypeScript
 * (moduleResolution "bundler"), which honors `exports`; `respectExternal`
 * makes it inline workspace packages, and only third-party imports stay
 * external.
 */
import { rollup } from "rollup"
import { dts } from "rollup-plugin-dts"
import { fileURLToPath } from "node:url"
import { dirname, resolve } from "node:path"

import { ENTRIES, isThirdParty } from "../entries.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
process.chdir(root)

const bundle = await rollup({
  input: ENTRIES,
  external: isThirdParty,
  plugins: [
    dts({
      respectExternal: true,
      tsconfig: resolve(root, "tsconfig.json"),
      compilerOptions: { moduleResolution: 100 /* Bundler */, declarationMap: false },
    }),
  ],
  onwarn(warning, warn) {
    if (warning.code === "CIRCULAR_DEPENDENCY") return
    warn(warning)
  },
})
await bundle.write({
  dir: resolve(root, "dist"),
  format: "es",
  entryFileNames: "[name].d.ts",
  chunkFileNames: "_types/[name]-[hash].d.ts",
})
await bundle.close()
console.log(`build-dts: ${Object.keys(ENTRIES).length} entries written to dist/`)
