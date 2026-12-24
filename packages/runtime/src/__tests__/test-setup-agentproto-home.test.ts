import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"

// Marks the child run below, so that it runs only the first test.
const CHILD = "AGENTPROTO_TEST_SETUP_CHILD"

describe("the package's test setup", () => {
  it("leaves AGENTPROTO_HOME out of the environment of a test", () => {
    expect(process.env.AGENTPROTO_HOME).toBeUndefined()
  })

  it.skipIf(process.env[CHILD] === "1")("drops an AGENTPROTO_HOME set by the shell that launched the run", () => {
    const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs")
    const done = spawnSync(process.execPath, [vitest, "run", "--reporter=dot", "test-setup-agentproto-home.test.ts"], {
      cwd: join(__dirname, "..", ".."),
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: process.env.TMPDIR ?? "/tmp", AGENTPROTO_HOME: "/nonexistent/invented-agentproto-home", [CHILD]: "1" },
      encoding: "utf8",
      timeout: 90_000,
    })
    expect(done.status, `${done.stdout}\n${done.stderr}`).toBe(0)
  }, 100_000)
})
