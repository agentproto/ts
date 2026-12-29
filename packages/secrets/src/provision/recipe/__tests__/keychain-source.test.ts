/** The macOS keychain source, with a fake `security` first on the PATH. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { execFile } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NothingStoredError, resolveSourceSpec, defineProvisionRecipe, readRecipeLoginJson, registerRecipe } from "../index.js"

vi.mock("node:child_process", async original => {
  const real = await original<typeof import("node:child_process")>()
  return { ...real, execFile: vi.fn(real.execFile) }
})

const platform = process.platform
const path = process.env.PATH
let dir: string

registerRecipe(
  defineProvisionRecipe({ id: "test-keychain", description: "fake", methods: [{ id: "default", source: { keychain: "Fake-item" } }] }),
)

function fakeSecurity(script: string) {
  writeFileSync(join(dir, "security"), `#!/bin/sh\n${script}\n`)
  chmodSync(join(dir, "security"), 0o755)
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fake-security-"))
  Object.defineProperty(process, "platform", { value: "darwin" })
  process.env.PATH = `${dir}:${path}`
})
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform })
  process.env.PATH = path
  rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(platform === "win32")("keychain source", () => {
  it("reads the item without holding the event loop, within a delay", async () => {
    fakeSecurity("sleep 0.4; echo secret")
    let ticks = 0
    const timer = setInterval(() => ticks++, 20)
    await expect(resolveSourceSpec({ keychain: "Fake-item" })).resolves.toBe("secret")
    clearInterval(timer)
    expect(ticks).toBeGreaterThan(3)
    expect(vi.mocked(execFile).mock.lastCall?.[2]).toMatchObject({ timeout: 15_000, killSignal: "SIGKILL" })
  })

  it("only `no such item` is an absence: a killed or failing read is not", async () => {
    fakeSecurity("exit 44")
    await expect(readRecipeLoginJson("test-keychain")).rejects.toBeInstanceOf(NothingStoredError)
    for (const script of ["exit 36", "kill -9 $$", "true"]) {
      fakeSecurity(script)
      const err = await readRecipeLoginJson("test-keychain").catch((e: unknown) => e)
      expect(err, script).toBeInstanceOf(Error)
      expect(err, script).not.toBeInstanceOf(NothingStoredError)
    }
  })
})
