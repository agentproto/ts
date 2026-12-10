import { readFileSync } from "node:fs"

import { defineConfig } from "vitest/config"
import { maxWorkers } from "../../vitest.shared"

// Unit tests live under src/ only. The `templates/` trees ship app-skeleton
// files (including a trame `tests/gate.test.mjs` written for node:test, to
// run inside a SCAFFOLDED app) — vitest must not pick those up as suites.
const sdkVersion: string = JSON.parse(
  readFileSync(new URL("../sdk/package.json", import.meta.url), "utf8"),
).version

export default defineConfig({
  define: { __SDK_VERSION_DEFINE__: JSON.stringify(sdkVersion) },
  test: {
    include: ["src/**/*.{test,spec}.?(c|m)[jt]s?(x)"],
    poolOptions: {
      threads: { maxThreads: maxWorkers() },
      forks: { maxForks: maxWorkers() },
    },
  },
})
