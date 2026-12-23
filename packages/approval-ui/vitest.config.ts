import { defineConfig } from "vitest/config"
import { maxWorkers } from "../../vitest.shared"

// happy-dom for the component tests (a DOM, no network).
export default defineConfig({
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
