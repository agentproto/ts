/** `daemon.env` must reach the launchd definition. HOME points at a temp dir
 *  and launchctl is a stub: the real service is never touched. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { daemonServiceEnv, paths, renderPlist, runDaemon, selfHealDaemonPath } from "../commands/daemon.js"

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "daemon-env-"))
  vi.stubEnv("HOME", home)
  vi.stubEnv("AGENTPROTO_HOME", join(home, ".agentproto"))
  // No login shell in the test: the PATH probe fails and falls back.
  vi.stubEnv("SHELL", "/usr/bin/false")
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

describe("daemon.env", () => {
  it.runIf(process.platform === "darwin" || process.platform === "linux")(
    "is written into the plist by start/restart, then settles",
    async () => {
      const { plist } = paths()
      expect(plist.startsWith(home)).toBe(true)
      mkdirSync(dirname(plist), { recursive: true })
      mkdirSync(join(home, ".agentproto"), { recursive: true })
      writeFileSync(
        plist,
        // Older versions left the file world-readable.
        renderPlist({ label: "sh.agentproto", fullArgv: [process.execPath], logPath: "/x", path: "/bin", workingDirectory: home }),
        { mode: 0o644 },
      )
      writeFileSync(
        join(home, ".agentproto", "config.json"),
        JSON.stringify({ version: 1, daemon: { env: { AGENTPROTO_OPERATOR_APPS: "@example/console", PATH: "/evil" } } }),
      )
      const calls: string[] = []
      const run = async (args: readonly string[]) => {
        calls.push(args[0]!)
        return { code: 0, stdout: "", stderr: "" }
      }

      expect(await selfHealDaemonPath(run)).toBe(true)
      const xml = readFileSync(plist, "utf8")
      expect(xml).toContain("<key>AGENTPROTO_OPERATOR_APPS</key><string>@example/console</string>")
      expect(xml).not.toContain("/evil")
      expect(statSync(plist).mode & 0o777).toBe(0o600)
      expect(calls).toEqual(expect.arrayContaining(["bootout", "bootstrap"]))

      calls.length = 0
      expect(await selfHealDaemonPath(run)).toBe(false)
      expect(calls).toEqual([])
    },
  )

  it.runIf(process.platform === "darwin")("is rendered by install", async () => {
    mkdirSync(join(home, ".agentproto"), { recursive: true })
    writeFileSync(
      join(home, ".agentproto", "config.json"),
      JSON.stringify({ version: 1, daemon: { env: { FLAG: "1" } } }),
    )
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true)
    try {
      expect(await runDaemon(["install", "--dry-run"])).toBe(0)
      expect(out.mock.calls.map(c => String(c[0])).join("")).toContain("<key>FLAG</key><string>1</string>")
    } finally {
      out.mockRestore()
    }
  })

  it("drops entries a service definition cannot carry", () => {
    const env = { OK_VAR: "1", "bad name": "x", COUNT: 3 } as unknown as Record<string, string>
    expect(daemonServiceEnv({ version: 1, daemon: { env } })).toEqual({ OK_VAR: "1" })
    expect(daemonServiceEnv({ version: 1 })).toEqual({})
  })
})
