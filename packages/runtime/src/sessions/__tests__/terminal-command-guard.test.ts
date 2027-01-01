/**
 * Terminals the daemon opens (`spawnPty`, whoever calls it) get the installed
 * command guard shims first on their PATH, governed by the host command-guard
 * config (mode file), like any other guarded session.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { ensureCommandGuardShims } from "../../command-guard-shim.js"
import { createSessionsRegistry } from "../sessions.js"
import type { SpawnPtyInput } from "../types.js"

describe("command guard in daemon terminals", () => {
  let root: string
  let shimDir: string
  let realDir: string

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "terminal-guard-"))
    realDir = join(root, "real")
    await mkdir(realDir)
    await writeFile(join(realDir, "pnpm"), "#!/bin/sh\necho real-pnpm\n", "utf8")
    await chmod(join(realDir, "pnpm"), 0o755)
    // The package-wide setup turns the guard off; without what a guarded
    // `pnpm test` or an agent session passes down.
    for (const name of Object.keys(process.env)) {
      if (name.startsWith("AGENTPROTO_COMMAND_GUARD") || name === "AGENTPROTO_SESSION_ID") vi.stubEnv(name, undefined)
    }
    vi.stubEnv("AGENTPROTO_GH_PROVENANCE", undefined)
    vi.stubEnv("AGENTPROTO_HOME", join(root, "home"))
    vi.stubEnv("PATH", [realDir, "/usr/bin", "/bin"].join(delimiter))
    shimDir = join(root, "home", "shims")
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  const install = (): Promise<string> => ensureCommandGuardShims({ baseDir: shimDir, home: join(root, "home") })

  function open(input: Partial<SpawnPtyInput> = {}): { env: Record<string, string>; ptyResumeEnv: unknown } {
    let env: Record<string, string> = {}
    const registry = createSessionsRegistry({
      persist: false,
      spawnPty: opts => {
        env = opts.env as Record<string, string>
        return { pid: 987_654_242, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} }
      },
    })
    const desc = registry.spawnPty({ workspaceSlug: "default", cwd: root, argv: ["bash"], cols: 80, rows: 24, ...input })
    return { env, ptyResumeEnv: desc.ptyResumeEnv }
  }

  it("puts the shims first, with its own caller and no bound of an agent session", async () => {
    await install()
    // Left in the daemon's env by the session it was started from.
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_TOP_WAIT", "90")
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD_ADMITTED", "1")
    const { env } = open()
    expect(env.PATH).toBe([shimDir, realDir, "/usr/bin", "/bin"].join(delimiter))
    expect(env).toMatchObject({
      AGENTPROTO_COMMAND_GUARD_CALLER: "terminal",
      AGENTPROTO_COMMAND_GUARD_ADMITTED: "0",
      AGENTPROTO_GH_PROVENANCE: "0",
    })
    // Mode is read from host config, not from the session env.
    expect(env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD")
    expect(env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD_TOP_WAIT")
    expect(env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD_MAX_WAIT")
  })

  it("keeps a PATH the caller gives and does not record its own env on the session", async () => {
    await install()
    const given = { PATH: ["/caller/bin", realDir].join(delimiter), AGENTPROTO_COMMAND_GUARD: "active" }
    const { env, ptyResumeEnv } = open({ env: given })
    expect(env.PATH).toBe([shimDir, "/caller/bin", realDir].join(delimiter))
    // Mode is host-config only; the terminal env does not carry it.
    expect(env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD")
    expect(ptyResumeEnv).toEqual(given)
  })

  it("does not inject a mode env; host config is the source of truth", async () => {
    await install()
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD", "active")
    expect(open().env).toMatchObject({ AGENTPROTO_COMMAND_GUARD_CALLER: "terminal" })
    expect(open().env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD")
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD", "")
    expect(open().env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD")
  })

  it("treats a native agent TUI like any terminal", async () => {
    await install()
    const { env } = open({ argv: ["claude", "--resume", "abc"] })
    expect(env.PATH!.split(delimiter)[0]).toBe(shimDir)
    expect(env).toMatchObject({ AGENTPROTO_COMMAND_GUARD_CALLER: "terminal" })
    // Mode comes from the host config file, not the session env.
    expect(env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD")
  })

  it("adds nothing until the shims are installed, nor when the guard is off", async () => {
    const bare = [realDir, "/usr/bin", "/bin"].join(delimiter)
    expect(open().env.PATH).toBe(bare)
    await install()
    expect(open().env.PATH).toBe([shimDir, bare].join(delimiter))
    expect(open({ env: { AGENTPROTO_COMMAND_GUARD: "off" } }).env.PATH).toBe(bare)
    vi.stubEnv("AGENTPROTO_COMMAND_GUARD", "off")
    const { env } = open()
    expect(env.PATH).toBe(bare)
    expect(env).not.toHaveProperty("AGENTPROTO_COMMAND_GUARD_CALLER")
  })

  it("on a host in active mode, a terminal command is governed by the host config", async () => {
    await install()
    const guardDir = join(root, "home", "command-guard")
    await mkdir(guardDir, { recursive: true })
    await writeFile(join(guardDir, "mode"), "active\n", "utf8")
    await writeFile(join(guardDir, "max-wait"), "0\n", "utf8")
    await writeFile(join(root, "pnpm-workspace.yaml"), "packages: []\n", "utf8")
    const { env } = open()
    // Workspace-wide build is refused by the host config, even for a terminal.
    const err = spawnSync("/bin/sh", ["-c", "pnpm build"], { cwd: root, env, encoding: "utf8" })
    expect(err.status).toBe(75)
    const [line] = (await readFile(join(guardDir, "journal.jsonl"), "utf8")).trim().split("\n")
    expect(JSON.parse(line!)).toMatchObject({ caller: "terminal", mode: "active", decision: "deny" })
  }, 20_000)
})
