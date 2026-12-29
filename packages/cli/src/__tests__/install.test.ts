/**
 * Tests for `agentproto install`'s adapter-package bootstrap behaviour.
 *
 * Covers the cold-install fix: when `resolveAdapter(slug)` fails because
 * the `@agentproto/adapter-<slug>` package isn't importable AND the slug
 * maps to a known catalog entry, the verb runs `npm i -g <pkg>` itself
 * instead of dying with "Install it with: npm i -g …".
 *
 * Driven through the public `runInstall` entrypoint. Mocks:
 *   - `../registry/resolve.js` → `resolveAdapter` (control success/failure)
 *   - `node:child_process` → `spawn` (capture npm/shell invocations)
 *   - `./setup.js` → `runSetup` (no-op; we don't exercise the setup pipeline)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"

const { resolveAdapterMock, spawnMock, runSetupMock, binOnPathMock, commandOnPathMock } =
  vi.hoisted(() => ({
    resolveAdapterMock: vi.fn(),
    spawnMock: vi.fn(),
    runSetupMock: vi.fn(),
    binOnPathMock: vi.fn(),
    commandOnPathMock: vi.fn(),
  }))

vi.mock("../registry/resolve.js", () => ({
  resolveAdapter: resolveAdapterMock,
  // Not exercised here; stub to avoid pulling the real lister.
  listInstalledAdapters: vi.fn(async () => []),
  listAdaptersWithCatalog: vi.fn(async () => []),
}))
vi.mock("node:child_process", async importOriginal => {
  const actual =
    await importOriginal<typeof import("node:child_process")>()
  return { ...actual, spawn: spawnMock }
})
vi.mock("../commands/setup.js", () => ({
  runSetup: runSetupMock,
}))
// The `vendored` install step (generic ACP agents) checks whether the bin is
// already on PATH before running its hint, and — for a shell-hint (uv/pip/…)
// — whether that package manager itself is on PATH. Mocked so these tests
// never depend on what's actually installed on the machine running them.
vi.mock("../registry/acp-generic.js", () => ({
  binOnPath: binOnPathMock,
}))
vi.mock("../registry/install-hint.js", async importOriginal => {
  const actual =
    await importOriginal<typeof import("../registry/install-hint.js")>()
  return { ...actual, commandOnPath: commandOnPathMock }
})

import { installNextSteps, runInstall } from "../commands/install.js"

/** A minimal fake AgentCliHandle with no install steps — the bootstrap path
 *  only needs `handle.install` and `handle.version_check` to be readable. */
function fakeHandle(slug: string) {
  return {
    slug,
    handle: {
      name: slug,
      install: [],
      version_check: undefined,
    },
    source: "npm" as const,
    packageName: `@agentproto/adapter-${slug}`,
  }
}

/** "could not load adapter" error matching resolveAdapter's real throw. */
function missingPackageError(slug: string): Error {
  const pkg = `@agentproto/adapter-${slug}`
  return new Error(
    `agentproto: could not load adapter '${slug}'. ` +
      `Tried '${pkg}'. Install it with: npm i -g ${pkg}\n  cause: Cannot find package '${pkg}'`
  )
}

/** Capture stdout/stderr writes into arrays. */
function captureStdio(): {
  out: string[]
  err: string[]
  restore: () => void
} {
  const out: string[] = []
  const err: string[] = []
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((c: unknown) => {
      out.push(String(c))
      return true
    })
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((c: unknown) => {
      err.push(String(c))
      return true
    })
  return { out, err, restore: () => {
    outSpy.mockRestore()
    errSpy.mockRestore()
  } }
}

/** spawn stub: returns a fake child that fires `exit` with the given code. */
function spawnExits(code: number) {
  spawnMock.mockImplementation(() => {
    const child = {
      on: (event: string, cb: (c: number) => void) => {
        if (event === "exit") queueMicrotask(() => cb(code))
        return child
      },
      once: (event: string, cb: (c: number) => void) => {
        if (event === "exit") queueMicrotask(() => cb(code))
        return child
      },
      stdout: { on: () => {}, setEncoding: () => ({ on: () => {} }) },
      stderr: { on: () => {}, setEncoding: () => ({ on: () => {} }) },
      unref: () => {},
    }
    return child
  })
}

/** spawn stub: the child was terminated by a signal (or exited with status
 *  137 on platforms that turn a signal into a plain code). */
function spawnKilled(code: number | null, signal: NodeJS.Signals | null) {
  const emit = (cb: (c: number | null, s?: NodeJS.Signals | null) => void) =>
    queueMicrotask(() => cb(code, signal))
  spawnMock.mockImplementation(() => {
    const child = {
      on: (event: string, cb: (c: number | null, s?: NodeJS.Signals | null) => void) => {
        if (event === "exit") emit(cb)
        return child
      },
      once: (event: string, cb: (c: number | null, s?: NodeJS.Signals | null) => void) => {
        if (event === "exit") emit(cb)
        return child
      },
      stdout: { on: () => {}, setEncoding: () => ({ on: () => {} }) },
      stderr: { on: () => {}, setEncoding: () => ({ on: () => {} }) },
      unref: () => {},
    }
    return child
  })
}

// A successful install now enrolls the adapter in `config.json`, so every
// suite pins AGENTPROTO_HOME (and HOME) to a throwaway dir — never the
// developer's real ~/.agentproto.
let suiteHome: string
let suitePrevAgentprotoHome: string | undefined
let suitePrevHome: string | undefined

beforeEach(() => {
  suiteHome = mkdtempSync(join(tmpdir(), "agp-install-suite-"))
  suitePrevAgentprotoHome = process.env.AGENTPROTO_HOME
  suitePrevHome = process.env.HOME
  process.env.HOME = suiteHome
  process.env.AGENTPROTO_HOME = join(suiteHome, ".agentproto")
  resolveAdapterMock.mockReset()
  spawnMock.mockReset()
  runSetupMock.mockReset()
  runSetupMock.mockResolvedValue(0)
  binOnPathMock.mockReset()
  binOnPathMock.mockImplementation(async (bin: string) => bin === "claude")
  commandOnPathMock.mockReset()
  commandOnPathMock.mockReturnValue(true)
})
afterEach(() => {
  vi.restoreAllMocks()
  if (suitePrevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = suitePrevAgentprotoHome
  if (suitePrevHome === undefined) delete process.env.HOME
  else process.env.HOME = suitePrevHome
  rmSync(suiteHome, { recursive: true, force: true })
})

describe("agentproto install — adapter package bootstrap", () => {
  it("dry-run on a missing known adapter prints the bootstrap line and exits 0", async () => {
    resolveAdapterMock.mockRejectedValue(missingPackageError("claude-code"))
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["claude-code", "--dry-run"])

    expect(code).toBe(0)
    expect(spawnMock).not.toHaveBeenCalled()
    const stdout = io.out.join("")
    expect(stdout).toMatch(/would run: npm i -g @agentproto\/adapter-claude-code/)
    io.restore()
  })

  it("runs `npm i -g` then re-resolves when the adapter is missing and not --dry-run", async () => {
    // First resolve fails (package missing); the retry after `npm i -g`
    // succeeds.
    resolveAdapterMock
      .mockRejectedValueOnce(missingPackageError("claude-code"))
      .mockResolvedValueOnce(fakeHandle("claude-code"))
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["claude-code"])

    expect(code).toBe(0)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [cmd, argv] = spawnMock.mock.calls[0]!
    expect(cmd).toBe("npm")
    expect(argv).toEqual(["install", "-g", "@agentproto/adapter-claude-code"])
    expect(resolveAdapterMock).toHaveBeenCalledTimes(2)
    const stdout = io.out.join("")
    expect(stdout).toMatch(/\[bootstrap\] running: npm i -g @agentproto\/adapter-claude-code/)
    io.restore()
  })

  it("does NOT npm-install when the adapter is already resolvable (even with --dry-run)", async () => {
    // Adapter resolves on the first try → bootstrap path never engages.
    resolveAdapterMock.mockResolvedValue(fakeHandle("claude-code"))
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["claude-code", "--dry-run"])

    expect(code).toBe(0)
    expect(spawnMock).not.toHaveBeenCalled()
    expect(resolveAdapterMock).toHaveBeenCalledTimes(1)
    const stdout = io.out.join("")
    expect(stdout).not.toMatch(/bootstrap/)
    io.restore()
  })

  it("surfaces the npm failure code and the manual install hint", async () => {
    resolveAdapterMock.mockRejectedValue(missingPackageError("claude-code"))
    spawnExits(42) // npm install fails
    const io = captureStdio()

    const code = await runInstall(["claude-code"])

    expect(code).toBe(42)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const stderr = io.err.join("")
    expect(stderr).toMatch(/npm i -g @agentproto\/adapter-claude-code failed/)
    expect(stderr).toMatch(/Install it manually/)
    io.restore()
  })

  it("reports a broken package when the post-install re-resolve still fails", async () => {
    resolveAdapterMock
      .mockRejectedValueOnce(missingPackageError("claude-code"))
      .mockRejectedValueOnce(new Error("package export is invalid"))
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["claude-code"])

    expect(code).toBe(1)
    const stderr = io.err.join("")
    expect(stderr).toMatch(/installed but could not be loaded/)
    expect(stderr).toMatch(/valid package\.json export/)
    expect(stderr).not.toMatch(/install manually/)
    io.restore()
  })

  it("an unknown slug gets a short message listing the known adapters — no stack, no fake npm package", async () => {
    resolveAdapterMock.mockRejectedValue(missingPackageError("nimporte"))
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["nimporte"])
    io.restore()
    expect(code).toBe(2)
    expect(spawnMock).not.toHaveBeenCalled()
    const stderr = io.err.join("")
    expect(stderr).toMatch(/^agentproto install: unknown adapter 'nimporte'\.\n/)
    expect(stderr).toMatch(/Known adapters: .*claude-code.*codex/)
    expect(stderr).toContain("See: agentproto install --help")
    expect(stderr).not.toContain("npm i -g @agentproto/adapter-nimporte")
    expect(stderr).not.toMatch(/\n\s+at /)
  })

  it("rethrows non-missing-package errors unchanged (no bootstrap attempt)", async () => {
    resolveAdapterMock.mockRejectedValue(
      new Error("agentproto: invalid adapter slug 'BadSlug'")
    )
    spawnExits(0)
    const io = captureStdio()

    await expect(runInstall(["bogus"])).rejects.toThrow(/invalid adapter slug/)
    expect(spawnMock).not.toHaveBeenCalled()
    io.restore()
  })
})

/** A resolved generic-ACP handle (acp-generic.ts's `acpHandleFromSpec`
 *  shape) — a single `vendored` install step + the hint stashed at
 *  `metadata.acpGeneric.install_hint`, matching mistral-vibe/kimi-cli/etc. */
function fakeGenericAcpHandle(slug: string, bin: string, hint: string) {
  return {
    slug,
    handle: {
      name: slug,
      install: [{ method: "vendored" as const, path: bin }],
      version_check: undefined,
      metadata: { acpGeneric: { install_hint: hint } },
    },
    source: "acp-catalog" as const,
  }
}

describe("agentproto install — vendored (generic ACP) step", () => {
  it("already on PATH ⇒ no-op success, no hint command run", async () => {
    resolveAdapterMock.mockResolvedValue(
      fakeGenericAcpHandle("mistral-vibe", "vibe-acp", "uv tool install mistral-vibe")
    )
    binOnPathMock.mockResolvedValue(true)
    const io = captureStdio()

    const code = await runInstall(["mistral-vibe"])

    expect(code).toBe(0)
    expect(spawnMock).not.toHaveBeenCalled()
    expect(io.out.join("")).toMatch(/already on PATH/)
    io.restore()
  })

  it("not on PATH ⇒ runs the shell-hint's package manager (this is the mistral-vibe fix)", async () => {
    resolveAdapterMock.mockResolvedValue(
      fakeGenericAcpHandle("mistral-vibe", "vibe-acp", "uv tool install mistral-vibe")
    )
    binOnPathMock.mockResolvedValue(false)
    commandOnPathMock.mockReturnValue(true)
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["mistral-vibe"])

    expect(code).toBe(0)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [cmd, argv] = spawnMock.mock.calls[0]!
    expect(cmd).toBe("uv")
    expect(argv).toEqual(["tool", "install", "mistral-vibe"])
    io.restore()
  })

  it("does not persist a phantom @agentproto/adapter-<slug> id for a generic ACP agent", async () => {
    resolveAdapterMock.mockResolvedValue(
      fakeGenericAcpHandle("mistral-vibe", "vibe-acp", "uv tool install mistral-vibe")
    )
    binOnPathMock.mockResolvedValue(true)
    const io = captureStdio()

    const code = await runInstall(["mistral-vibe"])
    io.restore()

    expect(code).toBe(0)
    let adapters: string[] = []
    try {
      const cfg = JSON.parse(
        readFileSync(join(process.env.AGENTPROTO_HOME!, "config.json"), "utf8")
      ) as { adapters?: string[] }
      adapters = cfg.adapters ?? []
    } catch {
      // no config written at all — also correct
    }
    expect(adapters).not.toContain("@agentproto/adapter-mistral-vibe")
  })

  it("not on PATH ⇒ npm-hint runs `npm install -g`", async () => {
    resolveAdapterMock.mockResolvedValue(
      fakeGenericAcpHandle("qwen-code", "qwen", "npm install -g @qwen-code/qwen-code")
    )
    binOnPathMock.mockResolvedValue(false)
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["qwen-code"])

    expect(code).toBe(0)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    const [cmd, argv] = spawnMock.mock.calls[0]!
    expect(cmd).toBe("npm")
    expect(argv).toEqual(["install", "-g", "@qwen-code/qwen-code"])
    io.restore()
  })

  it("hint's package manager itself missing ⇒ clear failure, no spawn attempted", async () => {
    resolveAdapterMock.mockResolvedValue(
      fakeGenericAcpHandle("mistral-vibe", "vibe-acp", "uv tool install mistral-vibe")
    )
    binOnPathMock.mockResolvedValue(false)
    commandOnPathMock.mockReturnValue(false)
    const io = captureStdio()

    const code = await runInstall(["mistral-vibe"])

    expect(code).not.toBe(0)
    expect(spawnMock).not.toHaveBeenCalled()
    expect(io.err.join("")).toMatch(/'uv' is not installed/)
    io.restore()
  })

  it("no install_hint and not on PATH ⇒ 'install manually' failure (true BYO binary)", async () => {
    resolveAdapterMock.mockResolvedValue({
      slug: "some-byo-cli",
      handle: {
        name: "some-byo-cli",
        install: [{ method: "vendored" as const, path: "some-byo-cli" }],
        version_check: undefined,
      },
      source: "acp-catalog" as const,
    })
    binOnPathMock.mockResolvedValue(false)
    const io = captureStdio()

    const code = await runInstall(["some-byo-cli"])

    expect(code).not.toBe(0)
    expect(spawnMock).not.toHaveBeenCalled()
    expect(io.err.join("")).toMatch(/bring-your-own/)
    io.restore()
  })
})

/** A claude-code-shaped first-party handle: one `npm -g` install step and a
 *  LOCAL presence probe (`npm ls -g … --depth=0`), matching the fixed
 *  manifest. The old `npm view … version` registry query can never fail, so
 *  it reported "already installed" on machines with nothing installed. */
function fakeClaudeCodeHandle() {
  return {
    slug: "claude-code",
    handle: {
      name: "claude-code",
      install: [
        {
          method: "npm" as const,
          package: "@agentclientprotocol/claude-agent-acp",
          global: true,
        },
      ],
      version_check: {
        cmd: "npm ls -g @agentclientprotocol/claude-agent-acp --depth=0",
        parse: "(\\d+\\.\\d+\\.\\d+)",
      },
    },
    source: "npm" as const,
    packageName: "@agentproto/adapter-claude-code",
  }
}

/** spawn stub dispatching on the invoked command: the version_check probe
 *  runs `bash -lc <cmd>` (stdio pipes); the install step runs `npm install`.
 */
/** `program`: the exit code of the installed program, run by its own path. */
function spawnDispatch(bash: { code: number; stdout?: string }, program = 0) {
  spawnMock.mockImplementation((cmd: string) => {
    if (cmd === "bash") {
      return {
        on: () => {},
        once: (event: string, cb: (c: number) => void) => {
          if (event === "exit") queueMicrotask(() => cb(bash.code))
          return undefined
        },
        stdout: {
          on: (_e: string, cb: (c: Buffer) => void) =>
            cb(Buffer.from(bash.stdout ?? "")),
        },
        stderr: { on: () => {} },
        unref: () => {},
      }
    }
    const child = {
      on: () => {},
      once: (event: string, cb: (c: number) => void) => {
        if (event === "exit") queueMicrotask(() => cb(cmd.startsWith("/") ? program : 0))
        return child
      },
      stdout: { on: () => {} },
      stderr: { on: () => {} },
      unref: () => {},
    }
    return child
  })
}

describe("agentproto install — version_check presence gating", () => {
  it("a failing (missing-binary) presence check does NOT short-circuit to already-installed", async () => {
    // `npm ls -g <pkg> --depth=0` exits 1 when the package is absent — the
    // virgin-machine case the registry query (`npm view`) lied about.
    resolveAdapterMock.mockResolvedValue(fakeClaudeCodeHandle())
    spawnDispatch({ code: 1 })
    const io = captureStdio()

    const code = await runInstall(["claude-code"])

    expect(code).toBe(0)
    // The install step ran: the planner did NOT take the already-installed
    // exit.
    const npmCall = spawnMock.mock.calls.find(([c]) => c === "npm")
    expect(npmCall).toBeDefined()
    expect(npmCall![1]).toEqual([
      "install",
      "-g",
      "@agentclientprotocol/claude-agent-acp",
    ])
    expect(io.out.join("")).not.toMatch(/already installed/)
    io.restore()
  })

  it("a passing presence check still short-circuits to already-installed", async () => {
    resolveAdapterMock.mockResolvedValue(fakeClaudeCodeHandle())
    spawnDispatch({
      code: 0,
      stdout: "`-- @agentclientprotocol/claude-agent-acp@0.75.1\n",
    })
    const io = captureStdio()

    const code = await runInstall(["claude-code"])

    expect(code).toBe(0)
    expect(spawnMock.mock.calls.find(([c]) => c === "npm")).toBeUndefined()
    expect(io.out.join("")).toMatch(/already installed \(version 0\.75\.1\)/)
    io.restore()
  })

  it("installs again only a package whose own program does not start, whatever the version check says", async () => {
    const root = mkdtempSync(join(tmpdir(), "install-silent-"))
    // Where the bootstrap installer puts it; its commands are not on PATH here.
    const prefix = join(root, ".agentproto/npm")
    const pkg = join(prefix, "lib/node_modules/@acme/agent")
    mkdirSync(pkg, { recursive: true })
    mkdirSync(join(prefix, "bin"))
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@acme/agent", version: "1.0.0", bin: { agent: "cli.js" } }))
    writeFileSync(join(pkg, "cli.js"), "")
    symlinkSync("../lib/node_modules/@acme/agent/cli.js", join(prefix, "bin/agent"))
    vi.stubEnv("PATH", "/usr/bin")
    vi.stubEnv("HOME", root)
    try {
      resolveAdapterMock.mockResolvedValue({
        ...fakeHandle("agent"),
        handle: {
          name: "agent", bin: "npx", bin_args: ["-y", "@acme/agent@1.0.0"],
          install: [{ method: "npm", package: "@acme/agent@1.0.0", global: true }],
          version_check: { cmd: "agent --version", parse: "(\\d+\\.\\d+\\.\\d+)", range: "=1.0.0" },
        },
      })
      const install = async (check: number, program: number) => {
        spawnMock.mockReset()
        spawnDispatch({ code: check, stdout: check === 0 ? "1.0.0" : "" }, program)
        const io = captureStdio()
        const code = await runInstall(["agent"])
        io.restore()
        return { code, out: io.out.join(""), err: io.err.join(""), npm: spawnMock.mock.calls.some(([c]) => c === "npm") }
      }
      // The check looks elsewhere: said, and never a reason to install again.
      for (let run = 0; run < 2; run++) {
        const misplaced = await install(127, 0)
        expect(misplaced).toMatchObject({ code: 0, npm: false })
        expect(misplaced.out).toContain("already installed")
        expect(misplaced.err).toContain("is installed and starts, but the version check of 'agent' does not find it (check exited 127)")
      }
      // The program does not start, before nor after the steps: a failure, even with a check that passes.
      for (const check of [127, 0]) {
        const broken = await install(check, 1)
        expect(broken).toMatchObject({ code: 1, npm: true })
        expect(broken.out).toContain("does not start (exit 1). Installing it again.")
        expect(broken.out).not.toContain("'agent' installed.")
        expect(broken.err).toContain("is installed but does not start (exit 1)")
      }
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("an npx adapter is installed when its exact npm package is, whatever command answers the version check", async () => {
    const root = mkdtempSync(join(tmpdir(), "install-pin-"))
    const npm = (name: string, version: string): string => {
      const prefix = join(root, name)
      const pkg = join(prefix, "lib/node_modules/@opencode/cli")
      mkdirSync(join(pkg, "bin"), { recursive: true })
      mkdirSync(join(prefix, "bin"))
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@opencode/cli", version, bin: { opencode: "bin/x", opencode2: "bin/x" } }))
      writeFileSync(join(pkg, "bin/x"), "")
      symlinkSync("../lib/node_modules/@opencode/cli/bin/x", join(prefix, "bin/opencode"))
      return join(prefix, "bin")
    }
    const curl = join(root, "curl/bin")
    mkdirSync(curl, { recursive: true })
    writeFileSync(join(curl, "opencode"), "")
    const [good, stale] = [npm("good", "2.6.7"), npm("stale", "2.6.6")]
    vi.stubEnv("HOME", root)
    try {
      for (const [path, installs] of [[[curl], true], [[stale], true], [[good], false], [[curl, good], false], [[stale, good], false]] as const) {
        vi.stubEnv("PATH", path.join(delimiter))
        spawnMock.mockReset()
        resolveAdapterMock.mockResolvedValue({
          ...fakeHandle("opencode"),
          handle: {
            name: "opencode", bin: "npx", bin_args: ["-y", "@opencode/cli@2.6.7", "acp"],
            install: [{ method: "npm", package: "@opencode/cli@2.6.7", global: true }],
            version_check: { cmd: "opencode --version", parse: "(\\d+\\.\\d+\\.\\d+)", range: "=2.6.7" },
          },
        })
        // The check always answers with the right version: the curl binary does too.
        spawnDispatch({ code: 0, stdout: "2.6.7\n" })
        const io = captureStdio()

        // The mocked npm installs nothing: still out of reach is a failure.
        expect(await runInstall(["opencode"])).toBe(installs ? 1 : 0)

        expect(spawnMock.mock.calls.some(([c]) => c === "npm")).toBe(installs)
        expect(io.out.join("").includes("not the npm package it runs, @opencode/cli@2.6.7")).toBe(installs)
        expect(io.err.join("").includes("apps cannot start 'opencode'")).toBe(installs)
        io.restore()
      }
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("does not warn about a version check failing for a missing companion CLI it is about to install", async () => {
    const root = mkdtempSync(join(tmpdir(), "install-codex-companion-"))
    const prefix = join(root, ".agentproto/npm")
    const pkg = join(prefix, "lib/node_modules/@agentclientprotocol/codex-acp")
    mkdirSync(pkg, { recursive: true })
    mkdirSync(join(prefix, "bin"))
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "2.17.0", bin: { "codex-acp": "cli.js" } }))
    writeFileSync(join(pkg, "cli.js"), "")
    symlinkSync("../lib/node_modules/@agentclientprotocol/codex-acp/cli.js", join(prefix, "bin/codex-acp"))
    vi.stubEnv("PATH", "/usr/bin")
    vi.stubEnv("HOME", root)
    try {
      resolveAdapterMock.mockResolvedValue({
        ...fakeHandle("codex"),
        handle: {
          name: "codex",
          bin: "npx",
          bin_args: ["-y", "@agentclientprotocol/codex-acp@2.17.0"],
          install: [{ method: "npm", package: "@agentclientprotocol/codex-acp@2.17.0", global: true }],
          version_check: { cmd: "npm ls -g @agentclientprotocol/codex-acp --depth=0", parse: "(\\d+\\.\\d+\\.\\d+)", range: "=2.17.0" },
        },
      })
      // @openai/codex is not installed yet; it appears after the companion install.
      binOnPathMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      const companionInstalled = () => spawnMock.mock.calls.some(([c, argv]) => c === "npm" && String(argv).includes("@openai/codex"))
      spawnDispatch({
        get code() {
          return companionInstalled() ? 0 : 1
        },
        stdout: "└── @agentclientprotocol/codex-acp@2.17.0",
      })
      const io = captureStdio()

      const code = await runInstall(["codex"])
      io.restore()

      expect(code).toBe(0)
      expect(io.out.join("")).toMatch(/already installed \(version 2\.17\.0\)/)
      expect(io.out.join("")).toContain("running npm install -g @openai/codex")
      expect(io.err.join("")).not.toContain("does not find it")
      expect(io.err.join("")).not.toContain("not on your PATH")
      const npmCall = spawnMock.mock.calls.find(([c, argv]) => c === "npm" && String(argv).includes("@openai/codex"))
      expect(npmCall).toBeDefined()
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("still warns about a misplaced adapter package once the missing companion CLI is installed", async () => {
    const root = mkdtempSync(join(tmpdir(), "install-codex-companion-"))
    const prefix = join(root, ".agentproto/npm")
    const pkg = join(prefix, "lib/node_modules/@agentclientprotocol/codex-acp")
    mkdirSync(pkg, { recursive: true })
    mkdirSync(join(prefix, "bin"))
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@agentclientprotocol/codex-acp", version: "2.17.0", bin: { "codex-acp": "cli.js" } }))
    writeFileSync(join(pkg, "cli.js"), "")
    symlinkSync("../lib/node_modules/@agentclientprotocol/codex-acp/cli.js", join(prefix, "bin/codex-acp"))
    vi.stubEnv("PATH", "/usr/bin")
    vi.stubEnv("HOME", root)
    try {
      resolveAdapterMock.mockResolvedValue({
        ...fakeHandle("codex"),
        handle: {
          name: "codex",
          bin: "npx",
          bin_args: ["-y", "@agentclientprotocol/codex-acp@2.17.0"],
          install: [{ method: "npm", package: "@agentclientprotocol/codex-acp@2.17.0", global: true }],
          version_check: { cmd: "npm ls -g @agentclientprotocol/codex-acp --depth=0", parse: "(\\d+\\.\\d+\\.\\d+)", range: "=2.17.0" },
        },
      })
      // @openai/codex is not installed yet; it appears after the companion install.
      binOnPathMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
      const companionInstalled = () => spawnMock.mock.calls.some(([c, argv]) => c === "npm" && String(argv).includes("@openai/codex"))
      spawnDispatch({
        get code() {
          return false ? 0 : 1
        },
        stdout: "└── @agentclientprotocol/codex-acp@2.17.0",
      })
      const io = captureStdio()

      const code = await runInstall(["codex"])
      io.restore()

      expect(code).toBe(0)
      expect(io.out.join("")).toMatch(/already installed \(version 2\.17\.0\)/)
      expect(io.out.join("")).toContain("running npm install -g @openai/codex")
      expect(io.err.join("").match(/does not find it/g)).toHaveLength(1)
      const npmCall = spawnMock.mock.calls.find(([c, argv]) => c === "npm" && String(argv).includes("@openai/codex"))
      expect(npmCall).toBeDefined()
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe("agentproto install — enables the adapter (install == adapters install)", () => {
  let home: string
  let prevHome: string | undefined
  let prevAgentprotoHome: string | undefined

  beforeEach(() => {
    prevHome = process.env.HOME
    prevAgentprotoHome = process.env.AGENTPROTO_HOME
    home = mkdtempSync(join(tmpdir(), "agentproto-install-enable-"))
    process.env.HOME = home
    process.env.AGENTPROTO_HOME = join(home, ".agentproto")
  })

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevAgentprotoHome === undefined) delete process.env.AGENTPROTO_HOME
    else process.env.AGENTPROTO_HOME = prevAgentprotoHome
    rmSync(home, { recursive: true, force: true })
  })

  function readConfig(): { adapters?: string[]; defaults?: { adapters?: Record<string, { auth?: { mode?: string } }>; harnesses?: Record<string, { auth?: { mode?: string } }> } } {
    return JSON.parse(
      readFileSync(join(home, ".agentproto", "config.json"), "utf8"),
    )
  }

  it("adds the adapter package to config.adapters after a successful install", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("claude-code"))
    const io = captureStdio()

    const code = await runInstall(["claude-code"])

    expect(code).toBe(0)
    expect(readConfig().adapters).toEqual(["@agentproto/adapter-claude-code"])
    expect(io.out.join("")).toMatch(/enabled '@agentproto\/adapter-claude-code'/)
    io.restore()
  })

  it("writes api-key auth when a matching provider key is already stored", async () => {
    resolveAdapterMock.mockResolvedValue({
      ...fakeHandle("claude-code"),
      handle: {
        ...fakeHandle("claude-code").handle,
        provider: "anthropic",
      },
    })
    mkdirSync(join(home, ".agentproto"), { recursive: true })
    writeFileSync(
      join(home, ".agentproto", "providers.json"),
      JSON.stringify({
        version: 1,
        providers: {
          anthropic: { apiKey: "sk-ant-test", updatedAt: new Date().toISOString() },
        },
      }),
    )
    const io = captureStdio()

    const code = await runInstall(["claude-code"])

    expect(code).toBe(0)
    expect(readConfig().defaults?.harnesses?.["claude-code"]?.auth?.mode).toBe(
      "api-key",
    )
    io.restore()
  })

  it("does not touch config on --dry-run", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("claude-code"))
    const io = captureStdio()

    const code = await runInstall(["claude-code", "--dry-run"])

    expect(code).toBe(0)
    expect(() => readConfig()).toThrow()
    expect(io.out.join("")).toMatch(/would enable '@agentproto\/adapter-claude-code'/)
    io.restore()
  })
})

describe("agentproto install — next steps after a successful install", () => {
  it("prints Next: setup, auth, doctor", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("claude-code"))
    binOnPathMock.mockResolvedValue(true)
    const io = captureStdio()

    const code = await runInstall(["claude-code"])
    io.restore()

    expect(code).toBe(0)
    const stdout = io.out.join("")
    expect(stdout).toContain("Next:\n")
    expect(stdout).toContain("  agentproto setup ")
    expect(stdout).toContain("  agentproto auth --help ")
    expect(stdout).toContain("  agentproto doctor ")
    expect(stdout).not.toContain("is not on PATH")
  })

  it("installs the missing Claude Code CLI with its npm scripts allowed", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("claude-code"))
    binOnPathMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["claude-code"])
    io.restore()

    expect(code).toBe(0)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(spawnMock.mock.calls[0]?.[1].join(" ")).toContain(
      "install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code",
    )
    expect(io.out.join("")).toContain("claude auth login")
    expect(io.out.join("")).toContain("auth.source claude-code-oauth")
  })

  it("installs the missing Codex CLI too, and offers its sign-in command", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("codex"))
    binOnPathMock.mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["codex"])
    io.restore()

    expect(code).toBe(0)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(spawnMock.mock.calls[0]?.[1].join(" ")).toContain("install -g @openai/codex")
    expect(io.out.join("")).toContain("codex login")
    expect(io.out.join("")).not.toContain("not on PATH")
  })

  it("leaves a Codex CLI that is already there alone, and installs nothing on --dry-run", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("codex"))
    binOnPathMock.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const io = captureStdio()

    await runInstall(["codex"])
    await runInstall(["codex", "--dry-run"])
    io.restore()

    expect(spawnMock).not.toHaveBeenCalled()
    expect(io.out.join("")).toContain("would run npm install -g @openai/codex")
  })

  it("says where the CLI went when this terminal does not see it, run from npx or a checkout", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("codex"))
    binOnPathMock.mockResolvedValue(false)
    spawnExits(0)
    const io = captureStdio()
    const argv1 = process.argv[1]!
    process.argv[1] = "/work/cli.mjs"
    try {
      expect(await runInstall(["codex"])).toBe(0)
    } finally {
      process.argv[1] = argv1
      io.restore()
    }
    expect(io.out.join("")).toContain("`codex` was installed in npm's global directory (see `npm prefix -g`)")
    expect(io.out.join("")).not.toContain("Install it:")
  })

  describe("a global install of the CLI whose directory this terminal does not see", () => {
    async function run(prefix: string) {
      resolveAdapterMock.mockResolvedValue(fakeHandle("codex"))
      binOnPathMock.mockResolvedValue(false)
      spawnExits(0)
      const io = captureStdio()
      const argv1 = process.argv[1]!
      process.argv[1] = join(prefix, "lib", "node_modules", "@agentproto", "cli", "dist", "cli.mjs")
      try {
        return { code: await runInstall(["codex"]), io }
      } finally {
        process.argv[1] = argv1
        io.restore()
      }
    }

    it("says where the command went when it is there", async () => {
      const prefix = mkdtempSync(join(tmpdir(), "install-prefix-"))
      mkdirSync(join(prefix, "bin"), { recursive: true })
      writeFileSync(join(prefix, "bin", process.platform === "win32" ? "codex.cmd" : "codex"), "")
      try {
        const { code, io } = await run(prefix)
        expect(code).toBe(0)
        expect(io.out.join("")).toContain(`\`codex\` was installed in ${process.platform === "win32" ? prefix : join(prefix, "bin")}`)
      } finally {
        rmSync(prefix, { recursive: true, force: true })
      }
    })

    it("fails with the command to run when npm succeeded but left no command there", async () => {
      const prefix = mkdtempSync(join(tmpdir(), "install-prefix-"))
      try {
        const { code, io } = await run(prefix)
        expect(code).toBe(1)
        expect(io.err.join("")).toContain("nothing was installed")
        expect(io.err.join("")).toContain("npm i -g @openai/codex")
        expect(io.out.join("")).not.toContain("was installed in")
      } finally {
        rmSync(prefix, { recursive: true, force: true })
      }
    })
  })

  describe("an npm child killed for lack of memory", () => {
    it("reports SIGKILL as likely OOM with free memory and next steps, and exits 137", async () => {
      resolveAdapterMock.mockResolvedValue(fakeHandle("codex"))
      binOnPathMock.mockResolvedValue(false)
      spawnKilled(null, "SIGKILL")
      const io = captureStdio()

      const code = await runInstall(["codex"])
      io.restore()

      expect(code).toBe(137)
      const stderr = io.err.join("")
      expect(stderr).toContain("npm was killed (signal SIGKILL), most likely out of memory")
      expect(stderr).toMatch(/this machine has \d+ MB free/)
      expect(stderr).toContain("Stop the daemon or use a larger machine, then run: npm i -g @openai/codex")
      // The old "npm finished, but ... nothing was installed" lie must be gone.
      expect(stderr).not.toContain("nothing was installed")
    })

    it("treats a plain exit status 137 as a SIGKILL too", async () => {
      resolveAdapterMock.mockResolvedValue(fakeHandle("codex"))
      binOnPathMock.mockResolvedValue(false)
      spawnExits(137)
      const io = captureStdio()

      const code = await runInstall(["codex"])
      io.restore()

      expect(code).toBe(137)
      const stderr = io.err.join("")
      expect(stderr).toContain("signal SIGKILL")
      expect(stderr).toContain("most likely out of memory")
      expect(stderr).toMatch(/this machine has \d+ MB free/)
    })

    it("reports it from an adapter npm install step as well", async () => {
      resolveAdapterMock.mockResolvedValue({
        ...fakeHandle("opencode"),
        handle: {
          name: "opencode",
          install: [{ method: "npm", package: "@opencode/cli@2.6.7", global: true }],
          version_check: undefined,
        },
      })
      binOnPathMock.mockResolvedValue(true)
      spawnKilled(null, "SIGKILL")
      const io = captureStdio()

      const code = await runInstall(["opencode"])
      io.restore()

      expect(code).toBe(137)
      const stderr = io.err.join("")
      expect(stderr).toContain("npm was killed (signal SIGKILL), most likely out of memory")
      expect(stderr).toContain("npm install -g --allow-scripts=@opencode/cli @opencode/cli@2.6.7")
    })
  })

  it("installNextSteps: a CLI just installed outside this terminal's PATH is not called missing", () => {
    const text = installNextSteps("codex", { bin: "codex", install: "npm i -g @openai/codex" }, "/p/bin")
    expect(text).toContain("`codex` was installed in /p/bin")
    expect(text).not.toContain("Install it:")
  })

  it("installs the missing OpenCode CLI at the adapter's pinned version", async () => {
    const adapter = fakeHandle("opencode")
    resolveAdapterMock.mockResolvedValue({
      ...adapter,
      handle: {
        ...adapter.handle,
        install: [{ method: "npm", package: "@opencode/cli@2.6.7", global: true }],
      },
    })
    spawnExits(0)
    const io = captureStdio()

    const code = await runInstall(["opencode"])
    io.restore()

    expect(code).toBe(0)
    expect(spawnMock).toHaveBeenCalledTimes(1)
    expect(spawnMock.mock.calls[0]?.[1].join(" ")).toContain(
      "install -g --allow-scripts=@opencode/cli @opencode/cli@2.6.7",
    )
    expect(io.out.join("")).toContain("opencode auth login")
  })

  it("no Next lines on --dry-run, nor when the caller asks for none (setup wizard)", async () => {
    resolveAdapterMock.mockResolvedValue(fakeHandle("claude-code"))
    const io = captureStdio()

    await runInstall(["claude-code", "--dry-run"])
    await runInstall(["claude-code"], { nextSteps: false })
    io.restore()

    expect(io.out.join("")).not.toContain("Next:")
  })

  it("installNextSteps: no warning line for an adapter with no companion CLI", () => {
    const text = installNextSteps("pi")
    expect(text.startsWith("Next:\n")).toBe(true)
    expect(text.trim().split("\n")).toHaveLength(4)
  })
})
