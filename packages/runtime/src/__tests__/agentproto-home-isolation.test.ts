/**
 * A daemon started with its own `AGENTPROTO_HOME` must neither read nor write
 * the default home (`~/.agentproto`). The default home is simulated by a
 * temporary `HOME`; the daemon's own home is a different temporary directory.
 * Every `fs` call is traced, a session is spawned through a fake adapter, and
 * the simulated default home must come out untouched.
 *
 * The one deliberate sharing is `SHARED_WITH_THE_USER_HOME`: other tools' own
 * config and credentials the daemon reads on purpose (read-only). It is a
 * short explicit list, and a test below proves each entry is read-only here.
 */

import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { agentprotoHome, expandHomePath } from "../agentproto-home.js"
import { configuredWorktreesRoot, resolveMaintainRepos } from "../git/maintain-repos.js"
import type { AgentSessionLike, AgentStreamEvent } from "../sessions/sessions.js"
import { traceFs, type FsTouch, type FsTrace } from "./helpers/fs-trace.js"

vi.setConfig({ testTimeout: 30_000 })

/**
 * Paths under the user's real home the daemon may READ on purpose, relative to
 * HOME: credentials and config of the CLIs it drives (their login is the
 * user's, not the daemon's). Never written, and never under `.agentproto`.
 */
export const SHARED_WITH_THE_USER_HOME: readonly RegExp[] = [
  /^\.claude(\.json)?(\/|$)/, // Claude Code login, settings, projects
  /^\.codex(\/|$)/, // Codex login and sessions
  /^\.hermes(\/|$)/,
  /^\.pi(\/|$)/,
  /^\.cloudflared(\/|$)/, // tunnel credentials
  /^Library\/Application Support\/(Claude|Codex|mastracode)(\/|$)/,
  /^\.local\/(share|state)(\/|$)/,
  /^\.config(\/|$)/,
  /^$/, // HOME itself (stat, realpath)
]

/**
 * Files a CHILD PROCESS the daemon runs writes in HOME by itself (the daemon
 * does not open them, so the fs trace cannot see them): `gh` keeps its device
 * id there. Not daemon state; listed so the exemption is explicit.
 */
export const WRITTEN_BY_CHILD_PROCESSES: readonly RegExp[] = [/^\.local(\/state(\/gh(\/.*)?)?)?$/]

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port
      srv.close(() => resolve(port))
    })
  })
}

async function walk(dir: string, acc: string[] = []): Promise<string[]> {
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name)
    acc.push(p)
    if (e.isDirectory()) await walk(p, acc)
  }
  return acc
}

let defaultHome: string // plays `~`
let ownHome: string // the daemon's AGENTPROTO_HOME
let workspace: string
const saved: Record<string, string | undefined> = {}

beforeEach(async () => {
  for (const k of ["HOME", "USERPROFILE", "AGENTPROTO_HOME"]) saved[k] = process.env[k]
  defaultHome = await mkdtemp(join(tmpdir(), "agp-iso-default-"))
  ownHome = await mkdtemp(join(tmpdir(), "agp-iso-own-"))
  workspace = await mkdtemp(join(tmpdir(), "agp-iso-ws-"))
  process.env.HOME = defaultHome
  process.env.USERPROFILE = defaultHome
  process.env.AGENTPROTO_HOME = ownHome
})

afterEach(async () => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  await Promise.all([defaultHome, ownHome, workspace].map((d) => rm(d, { recursive: true, force: true })))
})

describe("AGENTPROTO_HOME resolution", () => {
  it("follows AGENTPROTO_HOME, falls back to ~/.agentproto, and ignores an empty value", () => {
    expect(agentprotoHome()).toBe(ownHome)
    process.env.AGENTPROTO_HOME = "  "
    expect(agentprotoHome()).toBe(join(defaultHome, ".agentproto"))
    delete process.env.AGENTPROTO_HOME
    expect(agentprotoHome()).toBe(join(defaultHome, ".agentproto"))
  })

  it("expands ~/.agentproto/... to the daemon home but other ~/ paths to the user home", () => {
    expect(expandHomePath("~/.agentproto/sessions")).toBe(join(ownHome, "sessions"))
    expect(expandHomePath("~/.agentproto")).toBe(ownHome)
    expect(expandHomePath("~/.claude/x")).toBe(join(defaultHome, ".claude", "x"))
    expect(expandHomePath("/abs")).toBe("/abs")
  })
})

describe("maintain follows the daemon home", () => {
  it("looks for worktrees and the workspace registry under AGENTPROTO_HOME, not the default home", async () => {
    expect(configuredWorktreesRoot(undefined)).toBe(join(ownHome, "worktrees"))
    // resolveMaintainRepos with no injected `home` (the daemon's maintain_run path)
    await mkdir(join(ownHome, "worktrees"))
    await writeFile(join(ownHome, "workspaces.json"), JSON.stringify({ version: 1, workspaces: [] }))
    const resolved = await resolveMaintainRepos({ maintain: { all: true } } as never, { resolveRepoRoot: async () => undefined } as never)
    expect(resolved.scannedRoots.map((r) => relative(ownHome, r))).toContain("worktrees")
    expect(JSON.stringify(resolved)).not.toContain(defaultHome)
  })
})

describe("a daemon with its own AGENTPROTO_HOME leaves the default home alone", () => {
  let trace: FsTrace | undefined
  afterEach(() => trace?.stop())

  it("boots, serves a session and a conversation seat without reading or writing ~/.agentproto", async () => {
    // A decoy in the default home: a daemon that read it would pick it up.
    const decoy = join(defaultHome, ".agentproto")
    await mkdir(join(decoy, "workspaces", "default"), { recursive: true })
    await writeFile(join(decoy, "workspaces", "default", "RULES.md"), "DECOY-RULES\n")
    await writeFile(join(decoy, "sandboxes.json"), "{}\n")
    const before = (await walk(defaultHome)).sort()

    trace = traceFs([defaultHome])
    const { createGateway } = await import("../index.js")
    const prompts: string[] = []
    const gateway = await createGateway({
      workspace,
      specs: [],
      port: await freePort(),
      boot: false,
      persist: true,
      token: "iso-test-token",
      resolveAgentAdapter: async (slug: string) =>
        slug === "fake-cli"
          ? {
              commandPreview: "fake-cli",
              async startSession(): Promise<AgentSessionLike> {
                return {
                  sessionId: "fake-1",
                  async *send(message: unknown): AsyncIterable<AgentStreamEvent> {
                    prompts.push(typeof message === "string" ? message : JSON.stringify(message))
                    yield { kind: "text-delta", text: "hello" }
                    yield { kind: "turn-end", reason: "completed" }
                  },
                  async cancel() {},
                  async close() {},
                }
              },
            }
          : null,
    })
    try {
      const res = await fetch(`${gateway.url}/sessions/agent`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer iso-test-token" },
        body: JSON.stringify({ adapter: "fake-cli", cwd: workspace, prompt: "say hello" }),
      })
      expect(res.status, await res.clone().text()).toBeLessThan(300)
      await new Promise((r) => setTimeout(r, 500))
      await fetch(`${gateway.url}/sessions`, { headers: { authorization: "Bearer iso-test-token" } }).then((r) => r.text())
    } finally {
      await gateway.stop()
      trace.stop()
    }

    // 1. nothing under the simulated ~/.agentproto was touched, read or written
    const underDefault = (t: FsTouch): boolean => relative(defaultHome, t.path).split("/")[0] === ".agentproto" || /\/\.agentproto(\/|$)/.test(t.path.slice(defaultHome.length))
    const dotAgentproto = trace.touches.filter(underDefault)
    expect(dotAgentproto, `touched the default home:\n${dotAgentproto.map((t) => `${t.op} ${t.path}`).join("\n")}`).toEqual([])

    // 2. nothing was created anywhere under the simulated HOME
    const after = (await walk(defaultHome)).sort()
    const created = after.filter((p) => !before.includes(p)).map((p) => relative(defaultHome, p))
    expect(created.filter((p) => !WRITTEN_BY_CHILD_PROCESSES.some((re) => re.test(p)))).toEqual([])

    // 3. whatever else it touched in HOME is on the explicit shared list, read-only
    const others = trace.touches.filter((t) => !underDefault(t))
    const bad = others.filter((t) => t.kind === "write" || !SHARED_WITH_THE_USER_HOME.some((re) => re.test(relative(defaultHome, t.path))))
    expect(bad, `outside the shared list:\n${bad.map((t) => `${t.op} ${t.path}`).join("\n")}`).toEqual([])

    // 4. the default workspace's RULES.md in the default home never reached the session
    expect(prompts.join("\n")).not.toContain("DECOY-RULES")

    // 5. and the daemon did use its own home
    expect((await walk(ownHome)).length).toBeGreaterThan(0)
  })
})

describe("no new hard-coded default home", () => {
  /** Files that keep `~/.agentproto` on purpose: the OS service definitions (launchd, systemd, Task Scheduler) and the interactive onboarding wizard describe the machine's own install, not a daemon's state. */
  const ON_PURPOSE = [/^cli\/src\/commands\/daemon(\/|\.ts$)/, /^cli\/src\/onboarding\//, /^runtime\/src\/agentproto-home\.ts$/]
  const PACKAGES = ["runtime", "cli", "auth", "providers-store", "inference-endpoint", "worktree", "provider-kit", "sentinel"]

  it("no source derives a state path from homedir() without AGENTPROTO_HOME", async () => {
    const packagesDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..")
    const offenders: string[] = []
    for (const pkg of PACKAGES) {
      const files = (await walk(join(packagesDir, pkg, "src"))).filter((f) => f.endsWith(".ts") && !/__tests__|__fixtures__|\.test\.ts$|\.d\.ts$/.test(f))
      for (const f of files) {
        const rel = relative(packagesDir, f)
        if (ON_PURPOSE.some((re) => re.test(rel))) continue
        const lines = (await readFile(f, "utf8")).split("\n")
        lines.forEach((line, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(line)) return
          if (/homedir\(\)[^\n]{0,60}["']\.agentproto["']/.test(line) && !/AGENTPROTO_HOME/.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`)
        })
      }
    }
    expect(offenders).toEqual([])
  })

  it("every shared-home entry is outside the daemon home and is only ever read", () => {
    for (const re of SHARED_WITH_THE_USER_HOME) expect(re.test(".agentproto")).toBe(false)
    for (const re of SHARED_WITH_THE_USER_HOME) expect(re.test(".agentproto/sessions.json")).toBe(false)
  })
})
