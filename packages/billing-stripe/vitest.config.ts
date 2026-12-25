import { configDefaults, defineConfig } from "vitest/config"
import { maxWorkers } from "../../vitest.shared"

export default defineConfig({
  test: {
    // The live suite has its own config (vitest.live.config.ts) and is never collected here.
    exclude: [...configDefaults.exclude, "src/__tests__/live/**"],
    poolOptions: {
      threads: { maxThreads: maxWorkers() },
      forks: { maxForks: maxWorkers() },
    },
  },
})
