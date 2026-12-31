/** `daemon.env` must reach the launchd definition. HOME points at a temp dir
 *  and launchctl is a stub: the real service is never touched. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createAgentCliRuntime, type AgentCliDefinition } from "@agentproto/harness"
import { loadConfig } from "@agentproto/runtime/config"
import { compareDaemonEnv, filterDaemonEnv, resolveServeDaemonConfig } from "../commands/daemon/environment.js"
import { buildRuntimeStartOptions } from "../commands/serve/runtime-start-options.js"
import { runServe } from "../commands/serve.js"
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
  it("compares profile env settings again after the config changes", () => {
    const cfg = {
      activeProfile: "default",
      daemon: { env: { EXAMPLE_FLAG: "base" } },
      profiles: {
        default: { daemon: { env: { EXAMPLE_FLAG: "default" } } },
        explicit: { daemon: { env: { EXAMPLE_FLAG: "before" } } },
      },
    }
    const running = { EXAMPLE_FLAG: "before" }
    const status = (profile?: string) =>
      compareDaemonEnv({ daemon: resolveServeDaemonConfig(cfg, profile) }, running)
    expect(status("explicit").applied).toEqual(["EXAMPLE_FLAG"])
    expect(status().stale).toEqual(["EXAMPLE_FLAG"])
    cfg.profiles.explicit.daemon.env.EXAMPLE_FLAG = "after"
    expect(status("explicit").stale).toEqual(["EXAMPLE_FLAG"])
  })

  it("only treats launcher-managed names as case-insensitive on Windows", () => {
    const env = { PATH: "ignored", HOME: "ignored", Path: "custom", home: "custom" }
    expect(filterDaemonEnv(env, "linux")).toEqual({ Path: "custom", home: "custom" })
    expect(filterDaemonEnv(env, "win32")).toEqual({})
  })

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

  it.runIf(process.platform === "darwin")("redacts values in the launchd install preview", async () => {
    mkdirSync(join(home, ".agentproto"), { recursive: true })
    writeFileSync(
      join(home, ".agentproto", "config.json"),
      JSON.stringify({ version: 1, daemon: { env: { FLAG: "1" } } }),
    )
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true)
    try {
      expect(await runDaemon(["install", "--dry-run"])).toBe(0)
      expect(out.mock.calls.map(c => String(c[0])).join("")).toContain("<key>FLAG</key><string>[redacted]</string>")
    } finally {
      out.mockRestore()
    }
  })

  it("fills gaps in foreground serve and preserves even an empty caller value", async () => {
    mkdirSync(join(home, ".agentproto"), { recursive: true })
    writeFileSync(join(home, ".agentproto", "config.json"), JSON.stringify({
      version: 1,
      daemon: { env: { EXAMPLE_INHERITED: "configured", EXAMPLE_UNSET: "configured", PATH: "ignored", HOME: "ignored" } },
    }))
    vi.stubEnv("EXAMPLE_INHERITED", "")
    vi.stubEnv("EXAMPLE_UNSET", undefined)
    const path = process.env.PATH
    expect(await runServe(["--workspace", "/"])).toBe(2)
    expect(process.env.EXAMPLE_INHERITED).toBe("")
    expect(process.env.EXAMPLE_UNSET).toBe("configured")
    expect(process.env.PATH).toBe(path)
    expect(process.env.HOME).toBe(home)
  })

  it.runIf(process.platform !== "win32")("passes configured env to a spawned harness, with session env taking precedence", async () => {
    mkdirSync(join(home, ".agentproto"), { recursive: true })
    writeFileSync(join(home, ".agentproto", "config.json"), JSON.stringify({
      version: 1,
      daemon: { env: { EXAMPLE_FLAG: "configured" } },
    }))
    vi.stubEnv("EXAMPLE_FLAG", undefined)
    expect(await runServe(["--workspace", "/"])).toBe(2)

    const definition = {
      name: "standin",
      id: "standin",
      description: "stand-in process",
      version: "0.0.0",
      bin: "/bin/sh",
      bin_args: ["-c", 'printf "%s" "$EXAMPLE_FLAG" > probe.txt'],
      install: [{ method: "brew", package: "none" }],
      version_check: { cmd: "true", parse: "(.*)", range: "*", timeout_ms: 1000 },
      sandbox: "./SANDBOX.md",
      protocol: "print",
      print: {},
    } as unknown as AgentCliDefinition
    const runtime = createAgentCliRuntime(definition)
    for (const [expected, env] of [["configured", {}], ["session", { EXAMPLE_FLAG: "session" }]] as const) {
      const cwd = mkdtempSync(join(home, "session-"))
      const opts = buildRuntimeStartOptions({ cwd, env }, {})
      const session = await runtime.start(opts)
      try {
        for await (const event of session.send([{ type: "text", text: "probe" }])) {
          if (event.kind === "turn-end") break
        }
        expect(readFileSync(join(cwd, "probe.txt"), "utf8")).toBe(expected)
      } finally {
        await session.close()
      }
    }
  })

  it("compares freshly loaded config with the running environment and returns sorted names only", async () => {
    mkdirSync(join(home, ".agentproto"), { recursive: true })
    const configPath = join(home, ".agentproto", "config.json")
    const writeEnv = (env: Record<string, string>) =>
      writeFileSync(configPath, JSON.stringify({ version: 1, daemon: { env } }))
    vi.stubEnv("EXAMPLE_Z", undefined)
    vi.stubEnv("EXAMPLE_A", undefined)
    vi.stubEnv("EXAMPLE_MISSING", undefined)
    writeEnv({ EXAMPLE_Z: "original-z", EXAMPLE_A: "original-a" })
    expect(await runServe(["--workspace", "/"])).toBe(2)
    expect(compareDaemonEnv(await loadConfig(configPath), process.env)).toEqual({
      applied: ["EXAMPLE_A", "EXAMPLE_Z"], stale: [],
    })
    writeEnv({ EXAMPLE_Z: "changed-z", EXAMPLE_MISSING: "new-value", EXAMPLE_A: "original-a" })
    expect(compareDaemonEnv(await loadConfig(configPath), process.env)).toEqual({
      applied: ["EXAMPLE_A"], stale: ["EXAMPLE_MISSING", "EXAMPLE_Z"],
    })
  })

  it("drops entries a service definition cannot carry", () => {
    const env = { OK_VAR: "1", "bad name": "x", COUNT: 3 } as unknown as Record<string, string>
    expect(daemonServiceEnv({ version: 1, daemon: { env } })).toEqual({ OK_VAR: "1" })
    expect(daemonServiceEnv({ version: 1 })).toEqual({})
  })
})
