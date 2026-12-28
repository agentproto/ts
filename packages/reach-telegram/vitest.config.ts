import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { defineConfig } from "vitest/config"
import { maxWorkers } from "../../vitest.shared"

const reachPreviewSource = fileURLToPath(new URL("../reach/src/preview.ts", import.meta.url))
const reachIndexSource = fileURLToPath(new URL("../reach/src/index.ts", import.meta.url))
const reachBuilt = fileURLToPath(new URL("../reach/dist/index.mjs", import.meta.url))

export default defineConfig({
  resolve: {
    alias: existsSync(reachBuilt)
      ? []
      : [
          { find: "@agentproto/reach/preview", replacement: reachPreviewSource },
          { find: /^@agentproto\/reach$/, replacement: reachIndexSource },
        ],
  },
  test: {
    poolOptions: {
      threads: { maxThreads: maxWorkers() },
      forks: { maxForks: maxWorkers() },
    },
  },
})
