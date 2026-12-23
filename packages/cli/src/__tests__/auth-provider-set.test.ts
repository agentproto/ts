/**
 * `agentproto auth provider set` must finish the job: store the key, write
 * the `defaults.harnesses.<slug>.auth` block the spawn resolver requires, and
 * ask a running daemon to reload the provider store.
 *
 * Before this, the key was stored but ignored with a message asking the user
 * to hand-edit JSON (“providers.json already has a stored key … ignored
 * until that block exists”), and a daemon restart was left as an exercise.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runAuth } from "../commands/auth.js"

interface Config {
  defaults?: {
    adapters?: Record<string, { auth?: { mode?: string } }>
    harnesses?: Record<string, { auth?: { mode?: string } }>
  }
  adapters?: string[]
}

describe("agentproto auth provider set — writes adapter auth defaults", () => {
  let home: string
  let prevHome: string | undefined
  let prevAgentprotoHome: string | undefined
  let prevDaemonUrl: string | undefined

  beforeEach(() => {
    prevHome = process.env.HOME
    prevAgentprotoHome = process.env.AGENTPROTO_HOME
    prevDaemonUrl = process.env.AGENTPROTO_DAEMON_URL
    home = mkdtempSync(join(tmpdir(), "agentproto-provider-set-"))
    process.env.HOME = home
    process.env.AGENTPROTO_HOME = join(home, ".agentproto")
    // Do not discover the developer's real daemon: point at a dead port so
    // the reload attempt fails fast without touching anything.
    process.env.AGENTPROTO_DAEMON_URL = "http://127.0.0.1:1"
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevAgentprotoHome
    if (prevDaemonUrl === undefined) delete process.env.AGENTPROTO_DAEMON_URL
    else process.env.AGENTPROTO_DAEMON_URL = prevDaemonUrl
    rmSync(home, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function readConfig(): Config {
    return JSON.parse(
      readFileSync(join(home, ".agentproto", "config.json"), "utf8"),
    ) as Config
  }

  function writeConfig(cfg: Config): void {
    mkdirSync(join(home, ".agentproto"), { recursive: true })
    writeFileSync(
      join(home, ".agentproto", "config.json"),
      `${JSON.stringify(cfg, null, 2)}\n`,
    )
  }

  function captureStdout(): { lines: string[]; restore: () => void } {
    const lines: string[] = []
    const spy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation((chunk: unknown) => {
        lines.push(String(chunk))
        return true
      })
    return { lines, restore: () => spy.mockRestore() }
  }

  it("writes the api-key block for the canonical adapter (anthropic → claude-code)", async () => {
    const io = captureStdout()

    const code = await runAuth([
      "provider",
      "set",
      "anthropic",
      "sk-ant-test",
    ])

    expect(code).toBe(0)
    expect(readConfig().defaults?.harnesses?.["claude-code"]?.auth?.mode).toBe(
      "api-key",
    )
    expect(io.lines.join("")).toMatch(/api-key auth enabled for claude-code/)
    io.restore()
  })

  it("honors an explicit --harness slug", async () => {
    const io = captureStdout()
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)

    const code = await runAuth([
      "provider",
      "set",
      "anthropic",
      "sk-ant-test",
      "--harness",
      "opencode",
    ])

    expect(code).toBe(0)
    expect(readConfig().defaults?.harnesses?.["opencode"]?.auth?.mode).toBe(
      "api-key",
    )
    expect(stderr.mock.calls.map(c => String(c[0])).join("")).not.toContain("deprecated")
    stderr.mockRestore()
    io.restore()
  })

  it.each(["gemini", "gemini-cli"])("refuses the removed harness '%s' before storing anything", async (slug) => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
    const code = await runAuth(["provider", "set", "google", "AIza-FAKE", "--harness", slug])
    expect(code).toBe(2)
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toMatch(
      /was removed.*Use harness "antigravity" instead/,
    )
    expect(existsSync(join(home, ".agentproto"))).toBe(false)
  })

  it("still honors the deprecated --adapter slug, with a stderr warning", async () => {
    const io = captureStdout()
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)

    const code = await runAuth([
      "provider",
      "set",
      "anthropic",
      "sk-ant-test",
      "--adapter",
      "opencode",
    ])

    expect(code).toBe(0)
    expect(readConfig().defaults?.harnesses?.["opencode"]?.auth?.mode).toBe(
      "api-key",
    )
    expect(stderr.mock.calls.map(c => String(c[0])).join("")).toContain(
      "agentproto auth provider set: `--adapter` is deprecated and will be removed in the next major of @agentproto/runtime; use `--harness`",
    )
    stderr.mockRestore()
    io.restore()
  })

  it("never flips an explicit subscription choice to api-key", async () => {
    writeConfig({
      defaults: {
        adapters: { "claude-code": { auth: { mode: "subscription" } } },
      },
    })
    const io = captureStdout()

    const code = await runAuth(["provider", "set", "anthropic", "sk-ant-test"])

    expect(code).toBe(0)
    expect(readConfig().defaults?.adapters?.["claude-code"]?.auth?.mode).toBe(
      "subscription",
    )
    // The legacy block still counts as "already chosen": nothing is
    // written under the canonical key either.
    expect(readConfig().defaults?.harnesses).toBeUndefined()
    expect(io.lines.join("")).toMatch(/kept the existing auth mode/)
    io.restore()
  })
})
