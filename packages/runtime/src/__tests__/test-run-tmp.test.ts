/** A test run's temporary homes go with the run, also when a test is cut short (`vitest.tmp-root.ts`). */

import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"

// Marks the child run below, which kills its own worker in the middle of a test.
const CHILD = "AGENTPROTO_TEST_RUN_TMP_CHILD"
const isChild = process.env[CHILD] === "1"

describe("the temporary directory of a test run", () => {
  it.skipIf(isChild)("is removed after a worker dies, and nothing else is", () => {
    const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs")
    const sandbox = mkdtempSync(join(tmpdir(), "agp-run-tmp-"))
    // Someone else's, with a look-alike name.
    mkdirSync(join(sandbox, "agp-run-foreign"))
    try {
      const done = spawnSync(process.execPath, [vitest, "run", "--reporter=dot", "test-run-tmp.test.ts"], {
        cwd: join(__dirname, "..", ".."),
        env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TMPDIR: sandbox, [CHILD]: "1" },
        encoding: "utf8",
        timeout: 90_000,
      })
      expect(`${done.stdout}\n${done.stderr}`).toContain("home was set up")
      expect(done.status).not.toBe(0)
      expect(readdirSync(sandbox).filter(name => name.startsWith("agp-"))).toEqual(["agp-run-foreign"])
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  }, 100_000)

  it.runIf(isChild)("dies in the middle of a test", () => {
    if (homedir().startsWith(tmpdir())) process.stderr.write("home was set up\n")
    process.kill(process.pid, "SIGKILL")
  })
})
