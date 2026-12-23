import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { parse } from "yaml"
import {
  HERMES_GATEWAY_IDLE_EXIT_SECONDS,
  HERMES_SESSION_HOME_MARKER,
  deriveSessionConfig,
  filterDotenv,
  hermesRuntime,
  hermesStateHome,
  readHermesUsage,
  stopHermesSessionGateway,
} from "../index.js"

/**
 * A home per session, seen from the runtime agentproto uses. `hermes` on PATH is
 * a stub that records the home it was given and exits: no real hermes runs, and
 * the "real" home is a temp dir.
 */

const posix = process.platform !== "win32"
let base: string
let real: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hermes-home-")))
  real = join(base, "real")
  mkdirSync(real)
  vi.stubEnv("HERMES_HOME", real)
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  rmSync(base, { recursive: true, force: true })
})

function put(path: string, content = ""): void {
  const file = join(real, path)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, content, { mode: 0o600 })
}

const prepare = (dir: string, pinned: string[] = []) => {
  mkdirSync(dir, { recursive: true })
  return hermesStateHome.prepare!({ dir, realHome: real, env: {}, pinnedEnv: new Set(pinned) })
}

describe.runIf(posix)("hermesRuntime: one home per session", () => {
  beforeEach(() => {
    const bin = join(base, "bin")
    mkdirSync(bin)
    writeFileSync(
      join(bin, "hermes"),
      `#!/bin/sh\nprintf '%s\\n%s\\n' "$HERMES_HOME" "$HERMES_GATEWAY_LOCK_DIR" > "$HERMES_HOME/seen"\nexit 1\n`,
      { mode: 0o755 },
    )
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`)
  })

  it("two concurrent spawns get distinct homes and never link what the gateway owns", async () => {
    for (const f of ["gateway.lock", "gateway.pid", "gateway.sock", "state.db", "cron/jobs.json", "hooks/x/HOOK.yaml"]) put(f)
    for (const f of ["auth.json", "memories/MEMORY.md", "installs/a", "tools/b"]) put(f)
    const dirs = [join(base, "cfg", "a"), join(base, "cfg", "b")]
    const started = await Promise.allSettled(
      dirs.map(configDir => hermesRuntime().start({ cwd: base, configDir })),
    )
    // The stub is not an ACP server.
    expect(started.map(s => s.status)).toEqual(["rejected", "rejected"])

    for (const dir of dirs) {
      expect(readFileSync(join(dir, "seen"), "utf8").split("\n").slice(0, 2)).toEqual([dir, join(dir, "gateway-locks")])
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      for (const name of ["auth.json", "memories", "installs", "tools"]) {
        expect(readlinkSync(join(dir, name))).toBe(join(real, name))
      }
      for (const name of ["gateway.lock", "gateway.pid", "gateway.sock", "state.db", "cron", "hooks"]) {
        expect(existsSync(join(dir, name)), name).toBe(false)
      }
      expect(lstatSync(join(dir, "config.yaml")).isFile()).toBe(true)
    }
    expect(existsSync(join(real, "seen"))).toBe(false)
  })

  it("every home names the operator's tool store by the same path", async () => {
    // hermes fingerprints its shared install with this path: one path per home
    // made each session, then the operator's hermes, redo an update.
    put("tools/facts.json", "{}")
    writeFileSync(
      join(base, "bin", "hermes"),
      `#!/bin/sh\nprintf '%s' "$HERMES_RUNTIME_DIR" > "$HERMES_HOME/seen"\nexit 1\n`,
      { mode: 0o755 },
    )
    vi.stubEnv("HERMES_RUNTIME_DIR", undefined)
    for (const name of ["a", "b"]) {
      const configDir = join(base, "cfg", name)
      await expect(hermesRuntime().start({ cwd: base, configDir })).rejects.toThrow()
      expect(readFileSync(join(configDir, "seen"), "utf8")).toBe(join(real, "tools"))
    }
  })

  it("hands the session its system prompt even when the operator's .env names another file", async () => {
    put(".env", "AGENTPROTO_SYSTEM_PROMPT_FILE=/theirs.md\nHERMES_HOME=/theirs\nOTHER=1\n")
    const configDir = join(base, "cfg", "a")
    await expect(
      hermesRuntime().start({ cwd: base, configDir, appendSystemPrompt: "be brief" }),
    ).rejects.toThrow()
    expect(readFileSync(join(configDir, ".env"), "utf8")).toBe("OTHER=1\n")
  })

  it("says how to add the missing ACP package, from hermes' own stderr", async () => {
    writeFileSync(
      join(base, "bin", "hermes"),
      `#!/bin/sh\necho "From the Hermes environment, run: hermes pm install --extra acp" >&2\nexit 1\n`,
      { mode: 0o755 },
    )
    await expect(hermesRuntime().start({ cwd: base, configDir: join(base, "cfg", "a") })).rejects.toThrow(
      /hermes pm install --extra acp/,
    )
  })

  it("keeps that explanation when the lost connection is seen before it", async () => {
    writeFileSync(
      join(base, "bin", "hermes"),
      `#!/bin/sh\ntrap '' TERM\nexec 0<&- 1>&-\nsleep 0.3\necho "run: hermes pm install --extra acp" >&2\nexit 1\n`,
      { mode: 0o755 },
    )
    await expect(hermesRuntime().start({ cwd: base, configDir: join(base, "cfg", "a") })).rejects.toThrow(
      /hermes pm install --extra acp/,
    )
  })
})

describe("the session's files", () => {
  it.runIf(posix)("writes a private config.yaml and leaves the operator's alone, through a stale link too", async () => {
    put("config.yaml", "model: m\n")
    const dir = join(base, "s")
    mkdirSync(dir)
    symlinkSync(join(real, "config.yaml"), join(dir, "config.yaml"))
    await prepare(dir)
    expect(readFileSync(join(real, "config.yaml"), "utf8")).toBe("model: m\n")
    const own = join(dir, "config.yaml")
    expect(lstatSync(own).isFile()).toBe(true)
    expect(statSync(own).mode & 0o777).toBe(0o600)
    expect(parse(readFileSync(own, "utf8"))).toMatchObject({ model: "m" })
  })

  it("links .env, unless it assigns a name the spawn decided", async () => {
    put(".env", "OPENROUTER_API_KEY=theirs\nOTHER=1\n")
    await prepare(join(base, "a"), ["UNRELATED"])
    expect(lstatSync(join(base, "a", ".env")).isSymbolicLink()).toBe(true)

    await prepare(join(base, "a"), ["OPENROUTER_API_KEY"])
    const own = join(base, "a", ".env")
    expect(lstatSync(own).isSymbolicLink()).toBe(false)
    expect(readFileSync(own, "utf8")).toBe("OTHER=1\n")
    if (posix) expect(statSync(own).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(real, ".env"), "utf8")).toContain("OPENROUTER_API_KEY=theirs")
  })

  it("links each plugin except messaging platforms, and keeps one installed in the session", async () => {
    put("config.yaml", "plugins:\n  enabled: [good, chatty]\n")
    put("plugins/good/plugin.yaml", "name: good\n")
    put("plugins/chatty/plugin.yaml", "name: chatty\nkind: platform\n")
    const dir = join(base, "s")
    mkdirSync(join(dir, "plugins", "own"), { recursive: true })
    await prepare(dir)
    await prepare(dir)
    expect(readdirSync(join(dir, "plugins")).sort()).toEqual(["good", "own"])
    const config = parse(readFileSync(join(dir, "config.yaml"), "utf8"))
    expect(config.plugins.enabled).toEqual(["good"])
    expect(config.platforms.chatty).toEqual({ enabled: false })
  })

  it("starts on hermes' defaults when the operator's config is broken", async () => {
    put("config.yaml", "a: [1\n")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await prepare(join(base, "s"))
    expect(warn).toHaveBeenCalledOnce()
    expect(parse(readFileSync(join(base, "s", "config.yaml"), "utf8")).platforms.telegram).toEqual({ enabled: false })
  })
})

it("names no tool store when hermes keeps none here, or the operator already chose one", async () => {
  put("tools/other", "")
  expect(await prepare(join(base, "s"))).not.toHaveProperty("env.HERMES_RUNTIME_DIR")
  put("tools/facts.json", "{}")
  const dir = join(base, "t")
  mkdirSync(dir)
  const env = { HERMES_RUNTIME_DIR: "/theirs" }
  const own = await hermesStateHome.prepare!({ dir, realHome: real, env, pinnedEnv: new Set() })
  expect(own).not.toHaveProperty("env.HERMES_RUNTIME_DIR")
})

describe.runIf(posix)("a respawn with another system prompt", () => {
  /** `hermes` as a stub that logs its call and exits `code`. */
  const stub = (code: number) => {
    const bin = join(base, "bin")
    mkdirSync(bin, { recursive: true })
    writeFileSync(
      join(bin, "hermes"),
      `#!/bin/sh\necho "$* $HERMES_HOME $HERMES_SAFE_MODE" >> "${join(base, "calls")}"\nexit ${code}\n`,
      { mode: 0o755 },
    )
    return `${bin}:${process.env.PATH}`
  }
  const spawnWith = (text: string, PATH: string) => {
    const dir = join(base, "s")
    mkdirSync(dir, { recursive: true })
    const file = join(base, "prompt.md")
    writeFileSync(file, text)
    return hermesStateHome.prepare!({
      dir,
      realHome: real,
      env: { PATH, AGENTPROTO_SYSTEM_PROMPT_FILE: file },
      pinnedEnv: new Set(),
    })
  }
  const calls = () => (existsSync(join(base, "calls")) ? readFileSync(join(base, "calls"), "utf8").trim().split("\n") : [])

  it("asks hermes to rebuild the stored prompt, only when the text changed", async () => {
    const path = stub(0)
    await spawnWith("one", path)
    writeFileSync(join(base, "s", "state.db"), "")
    await spawnWith("one", path)
    expect(calls()).toEqual([])
    await spawnWith("two", path)
    expect(calls()).toEqual([`sessions refresh-prompts ${join(base, "s")} 1`])
    await spawnWith("two", path)
    expect(calls()).toHaveLength(1)
  })

  it("warns when hermes cannot, and asks again on the next spawn", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await spawnWith("one", stub(0))
    writeFileSync(join(base, "s", "state.db"), "")
    await spawnWith("two", stub(2))
    expect(warn).toHaveBeenCalledOnce()
    await spawnWith("two", stub(0))
    expect(calls()).toHaveLength(2)
  })
})

describe("deriveSessionConfig", () => {
  it("turns every platform and the web app off, wherever they are enabled", () => {
    const out = parse(
      deriveSessionConfig(
        [
          "platforms:",
          "  telegram: { enabled: true, token: SECRET }",
          "  homemade: { enabled: true }",
          "gateway:",
          "  slack: { enabled: true, keep: 1 }",
          "  platforms: { discord: { enabled: true } }",
          "  unmanaged_idle_exit_seconds: 9999",
          "whatsapp: { enabled: true, mode: x }",
          "webapp: { enabled: true, port: 9120 }",
        ].join("\n"),
      ),
    )
    for (const name of ["telegram", "homemade", "slack", "discord", "whatsapp"]) {
      expect(out.platforms[name]).toEqual({ enabled: false })
    }
    expect(out.gateway).toEqual({ slack: { keep: 1 }, unmanaged_idle_exit_seconds: HERMES_GATEWAY_IDLE_EXIT_SECONDS })
    expect(out.whatsapp).toEqual({ mode: "x" })
    expect(out.webapp).toEqual({ enabled: false, port: 9120 })
  })

  it("records the default plugins as installed, next to the ones already there", () => {
    const list = parse(deriveSessionConfig("_default_plugins_installed: [google, mine]"))._default_plugins_installed
    expect([...list].sort()).toEqual(["google", "hermes-mobile-app-connector", "mine", "qqbot", "weixin"])
  })

  it("keeps YAML 1.1 scalars, big integers and aliased blocks", () => {
    const out = deriveSessionConfig(
      "mode: 0755\nflag: yes\nchat: 12345678901234567890\nplatforms:\n  telegram: &t { enabled: true, x: 1 }\ncopy: *t\n",
    )
    expect(out).toContain("mode: 0755")
    expect(out).toContain("flag: yes")
    expect(out).toContain("12345678901234567890")
    expect(parse(out).copy).toEqual({ enabled: true, x: 1 })
  })

  it("keeps a lone dot, hermes' own terminal.cwd, as text", () => {
    const out = parse(deriveSessionConfig("terminal:\n  cwd: .\n  limit: .nan\n"), { version: "1.2" })
    expect(out.terminal).toEqual({ cwd: ".", limit: NaN })
  })

  it("accepts an empty file and refuses one that is not a mapping", () => {
    expect(parse(deriveSessionConfig("")).platforms.slack).toEqual({ enabled: false })
    expect(() => deriveSessionConfig("- a\n")).toThrow()
  })
})

it("filterDotenv drops an assignment with its whole quoted value", () => {
  const source = 'A=1\nexport KEY="line1\nline2"\n# KEY=comment\nB=2\n'
  expect(filterDotenv(source, new Set(["KEY"]))).toBe("A=1\n# KEY=comment\nB=2\n")
})

it("filterDotenv keeps the other values as they are", () => {
  // A line inside a value is not an assignment, and an escaped quote does not end one.
  const kept = 'A="x\nKEY=inside\ny"\nB="say \\"hi\nKEY=still inside"\n'
  expect(filterDotenv(`${kept}KEY="a \\" b\nC=in the value"\nD=1\n`, new Set(["KEY"]))).toBe(`${kept}D=1\n`)
  // A quote that never closes is an ordinary character.
  expect(filterDotenv('A="open\nKEY=1\nB=2\n', new Set(["KEY"]))).toBe('A="open\nB=2\n')
})

describe.runIf(posix)("stopHermesSessionGateway", () => {
  const children: ChildProcess[] = []
  afterEach(() => {
    for (const c of children.splice(0)) c.kill("SIGKILL")
  })

  /** A stand-in gateway, and the start time hermes would record for it. */
  async function gateway(): Promise<{ pid: number; startTime: number; exited: Promise<void> }> {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    children.push(child)
    const exited = new Promise<void>(r => child.once("exit", () => r()))
    await new Promise(r => child.once("spawn", r))
    const pid = child.pid!
    const stat = existsSync(`/proc/${pid}/stat`) ? readFileSync(`/proc/${pid}/stat`, "utf8") : undefined
    const startTime = stat ? Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]) : Math.round(Date.now() / 10)
    return { pid, startTime, exited }
  }
  const record = (dir: string, value: unknown) => {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "gateway.pid"), JSON.stringify(value))
  }
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }

  it("stops the gateway that recorded itself in this home", async () => {
    const dir = join(base, "s")
    const { pid, startTime, exited } = await gateway()
    mkdirSync(dir)
    record(dir, { pid, start_time: startTime, hermes_home: dir })
    await stopHermesSessionGateway(dir)
    await exited
    expect(alive(pid)).toBe(false)
  })

  it("never signals a gateway of another home, a recycled pid, or an unreadable record", async () => {
    const dir = join(base, "s")
    const { pid, startTime } = await gateway()
    for (const value of [
      { pid, start_time: startTime, hermes_home: real },
      { pid, start_time: startTime - 100_000, hermes_home: dir },
      { pid, hermes_home: dir },
      { pid: 1, start_time: startTime, hermes_home: dir },
      "nonsense",
    ]) {
      record(dir, value)
      await stopHermesSessionGateway(dir, { timeoutMs: 200 })
    }
    await stopHermesSessionGateway(join(base, "no-such-home"))
    await new Promise(r => setTimeout(r, 200))
    expect(alive(pid)).toBe(true)
  })
})

describe("readHermesUsage", () => {
  const seed = (dir: string, tokens: number) => {
    mkdirSync(dir, { recursive: true })
    const db = new DatabaseSync(join(dir, "state.db"))
    db.exec(
      "CREATE TABLE sessions (id TEXT PRIMARY KEY, estimated_cost_usd REAL, input_tokens INTEGER, output_tokens INTEGER)",
    )
    db.prepare("INSERT INTO sessions VALUES ('s1', 0.5, ?, 1)").run(tokens)
    db.close()
  }

  it("reads the session's own home, and the operator's for a session older than private homes", async () => {
    seed(real, 10)
    seed(join(base, "s"), 20)
    await prepare(join(base, "s"))
    // An older session's directory: hermes state in it means nothing.
    seed(join(base, "old"), 30)
    expect(await readHermesUsage("s1", { configDir: join(base, "s") })).toMatchObject({ tokensIn: 20 })
    expect(await readHermesUsage("s1", { configDir: join(base, "old") })).toMatchObject({ tokensIn: 10 })
    expect(await readHermesUsage("s1")).toMatchObject({ tokensIn: 10 })
  })
})

it.each(["", "gateway:\n", "model: x\n"])("writes a plain gateway mapping when the operator has none (%j)", source => {
  const text = deriveSessionConfig(source)
  expect(text).not.toContain("!!omap")
  expect(parse(text)).toMatchObject({ gateway: { unmanaged_idle_exit_seconds: HERMES_GATEWAY_IDLE_EXIT_SECONDS } })
})

describe.runIf(posix)("a guarded session's terminal commands", () => {
  const initFiles = (dir: string): unknown =>
    (parse(readFileSync(join(dir, "config.yaml"), "utf8")) as { terminal?: { shell_init_files?: unknown } }).terminal
      ?.shell_init_files
  const guard = async (dir: string, shims: string, env: Record<string, string> = { AGENTPROTO_COMMAND_GUARD_TOP_WAIT: "90" }) => {
    mkdirSync(dir, { recursive: true })
    await hermesStateHome.prepare!({ dir, realHome: real, env: { PATH: `${shims}:/usr/bin:/bin`, ...env }, pinnedEnv: new Set() })
    return join(dir, "agentproto-guard-path.sh")
  }

  it("sources, after the profiles, a file that puts the shims back first", async () => {
    put("config.yaml", "terminal:\n  shell_init_files: []\n  auto_source_bashrc: true\n")
    const dir = join(base, "s")
    const shims = join(base, "it's shims")
    const file = await guard(dir, shims)
    expect(initFiles(dir)).toEqual(["~/.profile", "~/.bash_profile", "~/.bashrc", file])
    // A login profile that puts another directory first, then our file.
    const profile = join(base, "profile")
    writeFileSync(profile, `export PATH="/opt/tools:$PATH"\n`)
    const path = execFileSync("/bin/sh", ["-c", '. "$1"; . "$2"; printf %s "$PATH"', "sh", profile, file], {
      env: { PATH: "/usr/bin:/bin" },
      encoding: "utf8",
    })
    expect(path).toBe(`${shims}:/opt/tools:/usr/bin:/bin`)
  })

  it("keeps the operator's own list, and profiles they turned off", async () => {
    const dir = join(base, "s")
    put("config.yaml", "terminal:\n  shell_init_files: [~/mine.sh]\n")
    const file = await guard(dir, "/shims")
    expect(initFiles(dir)).toEqual(["~/mine.sh", file])
    put("config.yaml", "terminal:\n  auto_source_bashrc: no\n")
    await guard(dir, "/shims")
    expect(initFiles(dir)).toEqual([file])
    put("config.yaml", "terminal:\n")
    await guard(dir, "/shims")
    expect(initFiles(dir)).toEqual(["~/.profile", "~/.bash_profile", "~/.bashrc", file])
  })

  it("leaves an unguarded session alone, also after a guarded one", async () => {
    put("config.yaml", "terminal:\n  timeout: 180\n")
    const dir = join(base, "s")
    const file = await guard(dir, "/shims")
    expect(existsSync(file)).toBe(true)
    await guard(dir, "/shims", {})
    expect(initFiles(dir)).toBeUndefined()
    expect(existsSync(file)).toBe(false)
  })
})
