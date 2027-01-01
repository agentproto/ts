import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    include: ["**/gaara.integration.test.ts"],
  },
})
