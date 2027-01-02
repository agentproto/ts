/** A test run must not be able to write to the developer's own home (`vitest.isolate-home.ts`). */

import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { describe, expect, it } from "vitest"
import { saveImportedMcps } from "@agentproto/runtime/mcp-imports"

// Set for the child run below: the home of a stand-in developer.
const OWNER = "AGENTPROTO_TEST_OWNER_HOME"
const owner = process.env[OWNER]

describe("the package's test home", () => {
  it.skipIf(owner !== undefined)("is set up before a suite runs", () => {
    const vitest = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs")
    const standIn = mkdtempSync(join(tmpdir(), "agp-test-owner-"))
    try {
      const done = spawnSync(process.execPath, [vitest, "run", "--reporter=dot", "test-home-isolation.test.ts"], {
        cwd: join(__dirname, "..", ".."),
        env: { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? "/tmp", HOME: standIn, [OWNER]: standIn },
        encoding: "utf8",
        timeout: 90_000,
      })
      expect(done.status, `${done.stdout}\n${done.stderr}`).toBe(0)
    } finally {
      rmSync(standIn, { recursive: true, force: true })
    }
  }, 100_000)

  it.runIf(owner !== undefined)("is not the developer's, and theirs cannot be written", async () => {
    expect(homedir()).not.toBe(owner)
    expect(process.env.AGENTPROTO_HOME).toBeUndefined()
    const taken = (globalThis as { takeHomeViolations?: () => string[] }).takeHomeViolations
    process.env.AGENTPROTO_HOME = join(owner!, ".agentproto")
    try {
      // The built runtime, both as the suites load it and as Node itself loads it.
      const native = createRequire(import.meta.url)("@agentproto/runtime/mcp-imports") as typeof import("@agentproto/runtime/mcp-imports")
      for (const save of [saveImportedMcps, native.saveImportedMcps]) {
        await expect(save({ version: 1, imports: [] })).rejects.toThrow("developer's own home")
      }
    } finally {
      delete process.env.AGENTPROTO_HOME
    }
    expect(taken?.().length).toBeGreaterThan(0)
    expect(existsSync(join(owner!, ".agentproto"))).toBe(false)
  })
})
