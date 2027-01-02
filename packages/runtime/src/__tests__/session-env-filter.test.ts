/**
 * The agent env filter is applied at session spawn boundaries: secret-looking
 * ambient variables are stripped (or only reported) by mode, while declared env
 * (worktree session.env, caller input.env, sandbox opts.env) still wins.
 */
import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const spawnedEnvs: Array<Record<string, string | undefined>> = []

function fakeChild(): ChildProcess {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill: vi.fn(),
  })
  queueMicrotask(() => child.emit("spawn"))
  return child as unknown as ChildProcess
}

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return {
    ...actual,
    spawn: vi.fn((bin: string, args: string[], opts: { env?: Record<string, string | undefined> }) => {
      spawnedEnvs.push({ ...(opts?.env ?? {}) })
      return fakeChild()
    }),
  }
})

const { createSessionsRegistry } = await import("../sessions/sessions.js")

let root: string
beforeEach(() => {
  spawnedEnvs.length = 0
  root = realpathSync(mkdtempSync(join(tmpdir(), "session-env-filter-")))
  vi.stubEnv("AGENTPROTO_HOME", root)
  vi.stubEnv("AGENTPROTO_COMMAND_GUARD", "off")
  vi.stubEnv("NPM_TOKEN", "secret-npm")
  vi.stubEnv("E2B_API_KEY", "secret-e2b")
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

describe("sessions.spawn env filter", () => {
  it("strips secret-looking ambient vars in on mode but keeps declared env", async () => {
    vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", "on")
    // Worktree session.env (git/session-env-file.ts) is read from <git-dir>/agentproto/session.env.
    const gitDir = join(root, ".git")
    mkdirSync(join(gitDir, "agentproto"), { recursive: true })
    writeFileSync(join(gitDir, "agentproto", "session.env"), "WORKTREE_SECRET=from-worktree\n")

    const reg = createSessionsRegistry({ persist: false })
    reg.spawn({
      workspaceSlug: "default",
      cwd: root,
      argv: ["node", "-e", "setInterval(()=>{},1e6)"],
      env: { CALLER_SECRET: "from-caller" },
      kind: "command",
    })

    expect(spawnedEnvs).toHaveLength(1)
    const env = spawnedEnvs[0]!
    expect(env.NPM_TOKEN).toBeUndefined()
    expect(env.E2B_API_KEY).toBeUndefined()
    // Declared env wins / is preserved.
    expect(env.WORKTREE_SECRET).toBe("from-worktree")
    expect(env.CALLER_SECRET).toBe("from-caller")
    // Ordinary ambient vars still pass through.
    expect(env.PATH).toBe(process.env.PATH)
    reg.shutdown()
  })

  it("keeps secret-looking ambient vars in observe mode", async () => {
    vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", "observe")
    const reg = createSessionsRegistry({ persist: false })
    reg.spawn({
      workspaceSlug: "default",
      cwd: root,
      argv: ["node", "-e", "setInterval(()=>{},1e6)"],
      kind: "command",
    })

    expect(spawnedEnvs).toHaveLength(1)
    const env = spawnedEnvs[0]!
    expect(env.NPM_TOKEN).toBe("secret-npm")
    expect(env.E2B_API_KEY).toBe("secret-e2b")
    reg.shutdown()
  })

  it("keeps secret-looking ambient vars in off mode", async () => {
    vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", "off")
    const reg = createSessionsRegistry({ persist: false })
    reg.spawn({
      workspaceSlug: "default",
      cwd: root,
      argv: ["node", "-e", "setInterval(()=>{},1e6)"],
      kind: "command",
    })

    expect(spawnedEnvs).toHaveLength(1)
    const env = spawnedEnvs[0]!
    expect(env.NPM_TOKEN).toBe("secret-npm")
    expect(env.E2B_API_KEY).toBe("secret-e2b")
    reg.shutdown()
  })
})

describe("sessions.spawnPty env filter", () => {
  it("strips secret-looking ambient vars in on mode but keeps declared env", async () => {
    vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", "on")
    const gitDir = join(root, ".git")
    mkdirSync(join(gitDir, "agentproto"), { recursive: true })
    writeFileSync(join(gitDir, "agentproto", "session.env"), "WORKTREE_SECRET=from-worktree\n")

    const ptyEnvs: Array<Record<string, string | undefined>> = []
    const reg = createSessionsRegistry({
      persist: false,
      spawnPty: ({ env }) => {
        ptyEnvs.push({ ...(env as Record<string, string | undefined>) })
        return {
          pid: 987_654_321,
          write: () => {},
          resize: () => {},
          kill: () => {},
          onData: () => {},
          onExit: () => {},
        }
      },
    })

    reg.spawnPty({
      workspaceSlug: "default",
      cwd: root,
      argv: ["bash"],
      cols: 80,
      rows: 24,
      env: { CALLER_SECRET: "from-caller" },
    })

    expect(ptyEnvs).toHaveLength(1)
    const env = ptyEnvs[0]!
    expect(env.NPM_TOKEN).toBeUndefined()
    expect(env.E2B_API_KEY).toBeUndefined()
    expect(env.WORKTREE_SECRET).toBe("from-worktree")
    expect(env.CALLER_SECRET).toBe("from-caller")
    expect(env.PATH).toBe(process.env.PATH)
    reg.shutdown()
  })

  it("keeps secret-looking ambient vars in observe mode", async () => {
    vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", "observe")
    const ptyEnvs: Array<Record<string, string | undefined>> = []
    const reg = createSessionsRegistry({
      persist: false,
      spawnPty: ({ env }) => {
        ptyEnvs.push({ ...(env as Record<string, string | undefined>) })
        return { pid: 987_654_321, write: () => {}, resize: () => {}, kill: () => {}, onData: () => {}, onExit: () => {} }
      },
    })
    reg.spawnPty({ workspaceSlug: "default", cwd: root, argv: ["bash"], cols: 80, rows: 24 })
    expect(ptyEnvs[0]!.NPM_TOKEN).toBe("secret-npm")
    expect(ptyEnvs[0]!.E2B_API_KEY).toBe("secret-e2b")
    reg.shutdown()
  })
})

describe("local sandbox env filter", () => {
  it("filters ambient env but preserves opts.env for the daemon child", async () => {
    vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", "on")
    const { localSandboxProvider } = await import("../sandbox/providers/local.js")

    const prevFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => ({ ok: true } as Response)) as unknown as typeof fetch
    let booted: Awaited<ReturnType<typeof localSandboxProvider.boot>> | undefined
    try {
      booted = await localSandboxProvider.boot({ kind: "local" } as never, {
        env: { CALLER_SECRET: "from-caller" },
      } as never)

      // The last spawn is the sandbox daemon (`agentproto serve`).
      const env = spawnedEnvs[spawnedEnvs.length - 1]!
      expect(env.NPM_TOKEN).toBeUndefined()
      expect(env.E2B_API_KEY).toBeUndefined()
      expect(env.CALLER_SECRET).toBe("from-caller")
      expect(env.PATH).toBe(process.env.PATH)
    } finally {
      await booted?.stop().catch(() => {})
      globalThis.fetch = prevFetch
    }
  })

  it("keeps secret-looking ambient vars in observe mode", async () => {
    vi.stubEnv("AGENTPROTO_AGENT_ENV_FILTER", "observe")
    const { localSandboxProvider } = await import("../sandbox/providers/local.js")

    const prevFetch = globalThis.fetch
    globalThis.fetch = vi.fn(async () => ({ ok: true } as Response)) as unknown as typeof fetch
    let booted: Awaited<ReturnType<typeof localSandboxProvider.boot>> | undefined
    try {
      booted = await localSandboxProvider.boot({ kind: "local" } as never, { env: {} } as never)
      const env = spawnedEnvs[spawnedEnvs.length - 1]!
      expect(env.NPM_TOKEN).toBe("secret-npm")
      expect(env.E2B_API_KEY).toBe("secret-e2b")
    } finally {
      await booted?.stop().catch(() => {})
      globalThis.fetch = prevFetch
    }
  })
})
