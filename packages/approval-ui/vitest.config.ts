import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import { maxWorkers } from "../../vitest.shared"

// happy-dom for the component tests (a DOM, no network).
//
// `@agentproto/reach/preview` resolves to the built `dist/preview.mjs` as soon as `reach` is built
// (CI always builds it first). When it is not built, the alias below reads the same file from source,
// so the tests run without a build; the file imports types only, so nothing else is pulled in.
const reachPreviewSource = fileURLToPath(new URL("../reach/src/preview.ts", import.meta.url))
const reachPreviewBuilt = fileURLToPath(new URL("../reach/dist/preview.mjs", import.meta.url))

export default defineConfig({
  resolve: {
    alias: existsSync(reachPreviewBuilt) ? {} : { "@agentproto/reach/preview": reachPreviewSource },
  },
  test: {
    include: ["src/**/__tests__/**/*.test.ts", "src/**/__tests__/**/*.test.tsx"],
    environment: "happy-dom",
    globals: false,
    poolOptions: {
      threads: { maxThreads: maxWorkers() },
      forks: { maxForks: maxWorkers() },
    },
  },
})
