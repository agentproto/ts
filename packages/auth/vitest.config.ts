import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    setupFiles: ["../../vitest.isolate-home.ts"],
  },
})
