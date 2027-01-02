import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    globalSetup: ["../../vitest.tmp-root.ts"],
    setupFiles: ["../../vitest.isolate-home.ts"],
  },
})
