/** What a command gets of the daemon's environment when an app's session asks for it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCommand } from "../../command-tools.js"

let dir: string
const printed = `process.stdout.write(JSON.stringify(process.env))`

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "app-command-env-"))
  vi.stubEnv("ACME_KEY", "of-the-daemon")
  vi.stubEnv("SSH_AUTH_SOCK", "/sock")
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe("a command an app's session asks the daemon to run", () => {
  it("does not get the daemon's keys, while the user's own commands still do", async () => {
    const run = async (forApp: boolean) => {
      const result = await runCommand({ command: process.execPath, args: ["-e", printed], cwd: dir, timeoutMs: 20_000, forApp, env: { ACME_SET: "x" } })
      return JSON.parse(result.stdout) as Record<string, string>
    }
    const ofApp = await run(true)
    expect(ofApp).toMatchObject({ ACME_SET: "x" })
    expect(ofApp.PATH).toBeTruthy()
    for (const name of ["ACME_KEY", "SSH_AUTH_SOCK"]) expect(ofApp).not.toHaveProperty(name)
    expect(await run(false)).toMatchObject({ ACME_KEY: "of-the-daemon", SSH_AUTH_SOCK: "/sock" })
  })
})
