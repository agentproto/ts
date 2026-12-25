import { describe, it, expect, vi, afterEach, beforeEach } from "vitest"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { delimiter, join } from "node:path"
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import type { AgentCliDefinition } from "../types.js"

/**
 * F34b: a pinned `npx -y pkg@x.y.z` adapter must not pay `npm exec`'s
 * pre-run tree scans (and its per-package cross-process lock) on every
 * spawn — those made plain claude-code spawns wait minutes behind an
 * unrelated worktree provision's `pnpm install` on the same disk.
 */

const spawnCalls: Array<{ bin: string; args: string[]; opts: { env?: Record<string, string> } }> = []

vi.mock("node:child_process", () => ({
  spawn: vi.fn((bin: string, args: string[], opts: { env?: Record<string, string> }) => {
    spawnCalls.push({ bin, args, opts })
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: false,
      kill: vi.fn(),
    })
    queueMicrotask(() => child.emit("spawn"))
    return child
  }),
}))

vi.mock("../protocol/acp-client.js", () => ({
  createAcpProtocolArm: vi.fn(() => ({
    sessionId: "acp-sess-1",
    async connect() {},
    async send() {},
    async *events() {},
    async cancel() {},
    async close() {},
  })),
}))

import { createAgentCliRuntime } from "../define-agent-cli.js"
import { npxCacheKey, resolveInstalledLaunch, resolveNpxFastPath } from "../npx-fast-path.js"

const PKG = "@agentclientprotocol/claude-agent-acp"
const SPEC = `${PKG}@0.81.2`

let cache: string

/** Lay out `<cache>/_npx/<hash>` the way `npx` itself leaves it. */
function seedNpxCache(spec: string, name: string, version: string, bin: unknown): string {
  const installDir = join(cache, "_npx", npxCacheKey([spec]))
  const pkgDir = join(installDir, "node_modules", name)
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name, version, bin }))
  writeFileSync(join(pkgDir, "cli.js"), "#!/usr/bin/env node\n")
  const binDir = join(installDir, "node_modules", ".bin")
  mkdirSync(binDir, { recursive: true })
  const binNames = typeof bin === "string" ? [name.replace(/^@[^/]+\//, "")] : Object.keys(bin as object)
  for (const b of binNames) symlinkSync(join(pkgDir, "cli.js"), join(binDir, b))
  return binDir
}

/** Lay out `<prefix>/{bin,lib/node_modules}` the way `npm i -g` leaves it.
 *  `owner` is the package the command links to, when not `name` itself. */
function seedGlobal(prefix: string, name: string, version: string, bin: string, owner = name): string {
  const root = join(cache, prefix)
  for (const pkg of new Set([name, owner])) {
    const pkgDir = join(root, "lib", "node_modules", pkg)
    mkdirSync(join(pkgDir, "bin"), { recursive: true })
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: pkg, version, bin: { [bin]: "bin/run" } }))
    writeFileSync(join(pkgDir, "bin", "run"), "")
  }
  mkdirSync(join(root, "bin"), { recursive: true })
  symlinkSync(join("..", "lib", "node_modules", owner, "bin", "run"), join(root, "bin", bin))
  return join(root, "bin")
}

beforeEach(() => {
  cache = mkdtempSync(join(tmpdir(), "npx-fast-path-"))
})

afterEach(() => {
  rmSync(cache, { recursive: true, force: true })
  spawnCalls.length = 0
  vi.unstubAllEnvs()
})

describe("npxCacheKey", () => {
  it("matches npm's own `_npx/<hash>` dir name for a real spec", () => {
    // Observed on disk: ~/.npm/_npx/698eb38f5d7f5a61 holds claude-agent-acp@0.81.2.
    expect(npxCacheKey([SPEC])).toBe("698eb38f5d7f5a61")
  })
})

describe("resolveNpxFastPath", () => {
  const env = () => ({ npm_config_cache: cache })

  it("resolves a cached exact-version spec to its bin, forwarding the rest of argv", () => {
    const binDir = seedNpxCache(SPEC, PKG, "0.81.2", { "claude-agent-acp": "cli.js" })
    const fast = resolveNpxFastPath("/usr/local/bin/npx", ["-y", SPEC, "--flag"], env(), { platform: "darwin" })
    expect(fast).toEqual({ bin: join(binDir, "claude-agent-acp"), args: ["--flag"], binDir })
  })

  it("picks the bin named after the unscoped package when there are several", () => {
    const binDir = seedNpxCache(SPEC, PKG, "0.81.2", { "claude-agent-acp": "cli.js", other: "cli.js" })
    expect(resolveNpxFastPath("npx", ["--yes", SPEC], env(), { platform: "darwin" })?.bin).toBe(
      join(binDir, "claude-agent-acp"),
    )
  })

  it("falls back to npx on a cache miss", () => {
    expect(resolveNpxFastPath("npx", ["-y", SPEC], env(), { platform: "darwin" })).toBeUndefined()
  })

  it("falls back when the cached version differs from the pin", () => {
    seedNpxCache(SPEC, PKG, "0.80.0", { "claude-agent-acp": "cli.js" })
    expect(resolveNpxFastPath("npx", ["-y", SPEC], env(), { platform: "darwin" })).toBeUndefined()
  })

  it("never bypasses an unpinned spec (npx's registry check is the update path)", () => {
    seedNpxCache("opencode-ai", "opencode-ai", "1.0.0", "cli.js")
    expect(resolveNpxFastPath("npx", ["-y", "opencode-ai", "acp"], env(), { platform: "darwin" })).toBeUndefined()
    expect(resolveNpxFastPath("npx", ["-y", `${PKG}@^0.81.0`], env(), { platform: "darwin" })).toBeUndefined()
  })

  it("leaves non-npx bins and argv without -y alone", () => {
    seedNpxCache(SPEC, PKG, "0.81.2", { "claude-agent-acp": "cli.js" })
    expect(resolveNpxFastPath("hermes", ["-y", SPEC], env(), { platform: "darwin" })).toBeUndefined()
    expect(resolveNpxFastPath("npx", [SPEC], env(), { platform: "darwin" })).toBeUndefined()
  })

  it("is off on Windows (.cmd shims)", () => {
    seedNpxCache(SPEC, PKG, "0.81.2", { "claude-agent-acp": "cli.js" })
    expect(resolveNpxFastPath("npx", ["-y", SPEC], env(), { platform: "win32" })).toBeUndefined()
  })
})

describe.skipIf(process.platform === "win32")("resolveNpxFastPath: package installed globally", () => {
  const NAME = "@opencode/cli"
  const ARGS = ["-y", `${NAME}@2.6.7`, "--log-level", "error", "acp"]
  const resolve = (...dirs: string[]) =>
    resolveNpxFastPath("npx", ARGS, { npm_config_cache: cache, PATH: dirs.join(delimiter) }, { platform: "linux" })

  it("runs the installed command when it is the pinned version", () => {
    const bin = seedGlobal("a", NAME, "2.6.7", "opencode")
    expect(resolve("/nowhere/bin", bin)).toEqual({
      bin: join(bin, "opencode"),
      args: ["--log-level", "error", "acp"],
    })
  })

  it("skips another version and keeps looking along PATH", () => {
    const other = seedGlobal("a", NAME, "2.6.6", "opencode")
    expect(resolve(other)).toBeUndefined()
    const pinned = seedGlobal("b", NAME, "2.6.7", "opencode")
    expect(resolve(other, pinned)?.bin).toBe(join(pinned, "opencode"))
  })

  it("does not run a command of the same name that belongs to another package", () => {
    expect(resolve(seedGlobal("a", NAME, "2.6.7", "opencode", "opencode-ai"))).toBeUndefined()
  })

  it("prefers the npx cache when both hold the version", () => {
    const bin = seedGlobal("a", NAME, "2.6.7", "opencode")
    const cached = seedNpxCache(`${NAME}@2.6.7`, NAME, "2.6.7", { opencode: "cli.js" })
    expect(resolve(bin)?.bin).toBe(join(cached, "opencode"))
  })
})

describe.skipIf(process.platform === "win32")("a package that names one file twice", () => {
  it("runs its first name, as npx does; two different files stay ambiguous", () => {
    const spec = "@acme/cli@1.0.0"
    const resolve = () => resolveNpxFastPath("npx", ["-y", spec], { npm_config_cache: cache }, { home: cache })?.bin
    const binDir = seedNpxCache(spec, "@acme/cli", "1.0.0", { tool: "cli.js", tool2: "cli.js" })
    expect(resolve()).toBe(join(binDir, "tool"))
    rmSync(join(cache, "_npx"), { recursive: true })
    seedNpxCache(spec, "@acme/cli", "1.0.0", { tool: "cli.js", tool2: "other.js" })
    expect(resolve()).toBeUndefined()
  })
})

describe.skipIf(process.platform === "win32")("resolveInstalledLaunch", () => {
  const NAME = "@acme/cli"
  const SPEC_ACME = `${NAME}@1.0.0`
  const launch = (args: string[], bin = "npx", platform?: NodeJS.Platform) =>
    resolveInstalledLaunch("acme", bin, args, { PATH: join(cache, "a", "bin") }, cache, platform)

  it("keeps what the adapter puts before the package, without npx's consent flag", () => {
    seedGlobal("a", NAME, "1.0.0", "cli")
    expect(launch(["-y", SPEC_ACME, "acp"])?.args).toEqual(["acp"])
    expect(launch(["--profile", "work", "-y", SPEC_ACME, "acp"])?.args).toEqual(["--profile", "work", "acp"])
    expect(launch(["--plain", "--yes", SPEC_ACME, "-y"])?.args).toEqual(["--plain", "-y"])
    // An option's value that reads like a package is not the one npx runs.
    expect(launch(["--with", "other@2.0.0", "-y", SPEC_ACME])?.args).toEqual(["--with", "other@2.0.0"])
  })

  it("drops every consent flag, and never guesses between a package and an option's value", () => {
    seedGlobal("a", NAME, "1.0.0", "cli")
    expect(launch(["-y", "--yes=true", SPEC_ACME, "acp"])?.args).toEqual(["acp"])
    expect(launch([SPEC_ACME, "acp"])?.args).toEqual(["acp"])
    expect(() => launch(["--with", "other@2.0.0", SPEC_ACME])).toThrow(/package not found/)
    expect(() => launch(["-y", "@acme/cli"])).toThrow(/package not found/)
  })

  it("takes npx's own options between its consent flag and the package, when none can own the package", () => {
    seedGlobal("a", NAME, "1.0.0", "cli")
    expect(launch(["-y", "--registry=https://npm.example.com", "--prefer-offline", SPEC_ACME, "acp"])?.args).toEqual(["acp"])
    expect(launch(["--plain", "--yes=true", "--quiet", SPEC_ACME, "acp"])?.args).toEqual(["--plain", "acp"])
    for (const option of ["--with", "--with=other@2.0.0", "--package=other@2.0.0", "--call=other", "--profile=work"]) expect(() => launch(["-y", option, SPEC_ACME]), option).toThrow(/package not found/)
  })

  it("names the package it did not find", () => {
    expect(() => launch(["--profile", "work", "-y", SPEC_ACME])).toThrow(/installed @acme\/cli@1\.0\.0, which is not installed/)
  })

  it("does not refuse a launch on Windows, whatever form npx has", () => {
    for (const bin of ["npx", "npx.cmd", "C:\\Program Files\\nodejs\\npx.cmd", "/opt/node/bin/npx"]) {
      expect(launch(["-y", SPEC_ACME], bin, "win32")).toBeUndefined()
    }
  })
})

describe.skipIf(process.platform === "win32")("start() — pinned npx adapter", () => {
  const def = {
    name: "claude-code",
    id: "claude-code",
    description: "fake",
    version: "0.1.0",
    bin: "npx",
    bin_args: ["-y", SPEC],
    install: [{ method: "npm", package: PKG, global: true }],
    sandbox: "./SANDBOX.md",
    protocol: "acp",
    acp: "./claude.ACP.md",
  } as AgentCliDefinition

  it("execs the cached bin directly, with its .bin dir first on PATH", async () => {
    const binDir = seedNpxCache(SPEC, PKG, "0.81.2", { "claude-agent-acp": "cli.js" })
    vi.stubEnv("npm_config_cache", cache)
    await createAgentCliRuntime(def).start({ cwd: "/tmp" })
    expect(spawnCalls[0]?.bin).toBe(join(binDir, "claude-agent-acp"))
    expect(spawnCalls[0]?.args).toEqual([])
    expect(spawnCalls[0]?.opts.env?.PATH?.split(delimiter)[0]).toBe(binDir)
  })

  it("execs the globally installed bin and leaves PATH in its order", async () => {
    const bin = seedGlobal("a", PKG, "0.81.2", "claude-agent-acp")
    vi.stubEnv("npm_config_cache", cache)
    // `/usr/bin` is only there to show the order is kept.
    vi.stubEnv("PATH", ["/usr/bin", bin].join(delimiter))
    await createAgentCliRuntime(def).start({ cwd: "/tmp" })
    expect(spawnCalls[0]?.bin).toBe(join(bin, "claude-agent-acp"))
    expect(spawnCalls[0]?.args).toEqual([])
    expect(spawnCalls[0]?.opts.env?.PATH?.split(delimiter).slice(0, 2)).toEqual(["/usr/bin", bin])
  })

  it("still spawns npx when the pinned version isn't cached yet", async () => {
    vi.stubEnv("npm_config_cache", cache)
    await createAgentCliRuntime(def).start({ cwd: "/tmp" })
    expect(spawnCalls[0]?.bin).toMatch(/npx$/)
    expect(spawnCalls[0]?.args).toEqual(["-y", SPEC])
  })
})
