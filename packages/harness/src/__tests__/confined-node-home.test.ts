/**
 * An agent whose Node, or whose own package, lives in the operator's home: the
 * layout the bootstrap installer creates (`~/.agentproto/node`,
 * `~/.agentproto/npm`). First which paths are named, then, where a confinement
 * backend exists, a stand-in agent started for real through it.
 *
 * `CONFINED_START_REQUIRED=1` (CI) fails instead of skipping without a backend.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { execFile, execFileSync } from "node:child_process"
import {
  chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { delimiter, dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveCommandSandbox } from "@agentproto/command-sandbox"
import { confinedNodeReadPaths } from "../confined-node-paths.js"
import { visibleBin, wrapAgentCliSpawn, type WrapAgentCliSpawnOptions } from "../command-sandbox-wrap.js"
import { createAgentCliRuntime } from "../define-agent-cli.js"
import type { AgentCliDefinition } from "../types.js"

const REQUIRED = process.env.CONFINED_START_REQUIRED === "1"
const SECRETS = [".agentproto/config.json", ".agentproto/auth-profiles.json", ".agentproto/adapter-config/s1/token", ".ssh/id_test", ".npmrc.bak"]

/** Tries every path of `PROBE`, then prints what it could read. */
const AGENT = `#!/usr/bin/env node
const { readFileSync } = require("node:fs")
const word = require("dep")
if (process.argv[2] === "acp") {
  require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
    const { id, method } = JSON.parse(line)
    const result = method === "initialize" ? { protocolVersion: 1, agentCapabilities: {} } : { sessionId: "stand-in" }
    if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
  })
} else {
  const read = {}
  for (const p of JSON.parse(process.env.PROBE)) {
    try { readFileSync(p); read[p] = true } catch { read[p] = false }
  }
  console.log(JSON.stringify({ word, read }))
}
`

let root: string
let home: string
let app: string
let prefix: string
let npm: string
let node: string
let cli: string
let childPath: string
/** The copied node runs by itself (a dynamically linked one may not). */
let nodeRuns = false

const put = (file: string, content: string, mode = 0o600): void => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content, { mode })
}

beforeAll(() => {
  // Not the system temp dir: the macOS confinement keeps that one open.
  const base = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "node_modules", ".cache")
  mkdirSync(base, { recursive: true })
  root = realpathSync(mkdtempSync(join(base, "confined-home-")))
  home = join(root, "home")
  app = join(root, "app")
  mkdirSync(app)
  prefix = join(home, ".agentproto", "node")
  npm = join(home, ".agentproto", "npm")
  node = join(prefix, "bin", "node")
  mkdirSync(dirname(node), { recursive: true })
  copyFileSync(realpathSync(process.execPath), node, constants.COPYFILE_FICLONE)
  chmodSync(node, 0o755)
  put(join(prefix, "lib/node_modules/npm/package.json"), `{"name":"npm","version":"1.0.0"}`)
  put(join(prefix, "lib/node_modules/npm/lib/cli.js"), `module.exports = "npx ran"`)
  put(join(prefix, "lib/node_modules/npm/bin/npx-cli.js"), `#!/usr/bin/env node\nconsole.log(require("../lib/cli.js"))\n`, 0o755)
  symlinkSync("../lib/node_modules/npm/bin/npx-cli.js", join(prefix, "bin", "npx"))
  const pkg = join(npm, "lib/node_modules/stand-in-agent")
  cli = join(pkg, "cli.js")
  put(join(pkg, "package.json"), `{"name":"stand-in-agent","version":"1.0.0","bin":"cli.js"}`)
  put(cli, AGENT, 0o755)
  put(join(pkg, "node_modules/dep/index.js"), `module.exports = "dep loaded"`)
  mkdirSync(join(npm, "bin"))
  symlinkSync("../lib/node_modules/stand-in-agent/cli.js", join(npm, "bin", "stand-in-agent"))
  mkdirSync(join(home, ".agentproto", "bin"))
  symlinkSync(node, join(home, ".agentproto", "bin", "node"))
  for (const s of SECRETS) put(join(home, s), "secret")
  childPath = [join(prefix, "bin"), join(npm, "bin"), "/usr/bin", "/bin"].join(delimiter)
  try {
    execFileSync(node, ["-v"], { stdio: "ignore" })
    nodeRuns = true
  } catch {
    nodeRuns = false
  }
}, 60_000)

afterAll(() => rmSync(root, { recursive: true, force: true }))

const paths = (over: Partial<Parameters<typeof confinedNodeReadPaths>[0]> = {}): string[] =>
  confinedNodeReadPaths({ bin: join(prefix, "bin", "npx"), args: [], path: childPath, home, execPath: node, ...over }).sort()

describe("confinedNodeReadPaths", () => {
  const nodeGrants = (): string[] => [node, join(prefix, "lib", "node_modules")]
  const npmGrants = (): string[] => [join(npm, "bin"), join(npm, "lib", "node_modules")]

  it("npx of a Node in the home: the binary and its module directory, nothing else", () => {
    expect(paths()).toEqual(nodeGrants())
  })

  it("an agent installed in ~/.agentproto/npm: its bin and modules too, by link or by script", () => {
    expect(paths({ bin: join(npm, "bin", "stand-in-agent") })).toEqual([...nodeGrants(), ...npmGrants()].sort())
    expect(paths({ bin: "stand-in-agent" })).toEqual([...nodeGrants(), ...npmGrants()].sort())
    expect(paths({ bin: node, args: [cli, "acp"] })).toEqual([...nodeGrants(), ...npmGrants()].sort())
  })

  it("follows the link to the real node", () => {
    expect(paths({ bin: "/usr/bin/env", path: join(home, ".agentproto", "bin") })).toEqual(nodeGrants())
  })

  it("names nothing outside the home", () => {
    expect(paths({ home: join(root, "app") })).toEqual([])
  })

  it("opens nothing when a computed path is the home, ~/.agentproto, or above", () => {
    const nested = join(prefix, "lib", "node_modules", "npm")
    expect(paths({ home: nested })).toEqual([])
    // ~/.agentproto itself is the module directory of the node that runs.
    const odd = join(root, "odd")
    mkdirSync(join(odd, "p/bin"), { recursive: true })
    mkdirSync(join(odd, "p/lib/node_modules"), { recursive: true })
    copyFileSync(cli, join(odd, "p/bin/node"))
    mkdirSync(join(odd, "home"))
    symlinkSync(join(odd, "p/lib/node_modules"), join(odd, "home/.agentproto"))
    expect(paths({ home: join(odd, "home"), execPath: "/none/node", bin: "/bin/sh", path: join(odd, "p/bin") })).toEqual([])
  })

  it("does not follow a module directory that is a link, wherever it leads", () => {
    const linkedNode = join(home, "linked-node")
    mkdirSync(join(linkedNode, "bin"), { recursive: true })
    mkdirSync(join(linkedNode, "lib"))
    mkdirSync(join(home, "private/lib/node_modules"), { recursive: true })
    copyFileSync(cli, join(linkedNode, "bin/node"))
    symlinkSync(join(home, "private/lib/node_modules"), join(linkedNode, "lib/node_modules"))
    expect(paths({ execPath: "/none/node", bin: "/bin/sh", path: join(linkedNode, "bin") })).toEqual([join(linkedNode, "bin/node")])
  })

  it("~/.agentproto linked to another place: the same files, by both names, and never the whole of it", () => {
    for (const state of [join(root, "disk", "state"), join(root, "linked-home", "state")]) {
      const linkedHome = join(root, "linked-home")
      rmSync(linkedHome, { recursive: true, force: true })
      mkdirSync(linkedHome)
      mkdirSync(join(state, "node/bin"), { recursive: true })
      mkdirSync(join(state, "node/lib/node_modules"), { recursive: true })
      mkdirSync(join(state, "npm/lib/node_modules/x"), { recursive: true })
      mkdirSync(join(state, "npm/bin"), { recursive: true })
      put(join(state, "node/bin/node"), "", 0o755)
      put(join(state, "npm/lib/node_modules/x/cli.js"), "")
      const link = join(linkedHome, ".agentproto")
      symlinkSync(state, link)
      const over = { home: linkedHome, bin: join(link, "node/bin/node"), execPath: "/nowhere/node", path: join(link, "node/bin"), args: [join(link, "npm/lib/node_modules/x/cli.js")] }
      const files = ["node/bin/node", "node/lib/node_modules", "npm/bin", "npm/lib/node_modules"]
      expect(paths(over)).toEqual(files.flatMap(f => [join(link, f), join(state, f)]).sort())
      // A closed place stays closed under both names.
      expect(paths({ ...over, hidden: [state] })).toEqual([])
      // The link leads to a Node's own prefix: its modules would hold ~/.agentproto itself.
      rmSync(link)
      mkdirSync(join(state, "node/lib/node_modules/state"))
      symlinkSync(join(state, "node/lib/node_modules/state"), link)
      expect(paths({ ...over, bin: join(state, "node/bin/node"), path: join(state, "node/bin"), args: [] })).toEqual([])
    }
  })

  it("~/.agentproto linked to the home, or above it, opens nothing", () => {
    const upHome = join(root, "up", "home")
    const outside = join(root, "up", "node")
    mkdirSync(upHome, { recursive: true })
    put(join(outside, "bin/node"), "", 0o755)
    mkdirSync(join(outside, "lib/node_modules"), { recursive: true })
    for (const target of [upHome, dirname(upHome), "/"]) {
      symlinkSync(target, join(upHome, ".agentproto"))
      expect(paths({ home: upHome, bin: join(outside, "bin/node"), execPath: "/nowhere/node", path: join(outside, "bin") })).toEqual([])
      rmSync(join(upHome, ".agentproto"))
    }
  })

  it("a closed ~/.agentproto elsewhere: only what the caller opens again there, by both names", () => {
    const [linkedHome, state] = [join(root, "closed-home"), join(root, "closed-state")]
    mkdirSync(linkedHome)
    mkdirSync(join(state, "node/lib/node_modules"), { recursive: true })
    put(join(state, "node/bin/node"), "", 0o755)
    symlinkSync(state, join(linkedHome, ".agentproto"))
    const at = join(linkedHome, ".agentproto", "node/bin")
    const over = { home: linkedHome, bin: join(at, "node"), execPath: "/nowhere/node", path: at, hidden: [state] }
    expect(paths(over)).toEqual([])
    expect(paths({ ...over, reopened: [join(state, "node/bin")] })).toEqual([join(at, "node"), join(state, "node/bin/node")].sort())
    // Opened by the caller around the closed place, not inside it: that opens nothing.
    expect(paths({ ...over, reopened: [root] })).toEqual([])
    // A closed place inside the grant.
    expect(paths({ ...over, hidden: [state, join(state, "node/lib/node_modules/x")], reopened: [join(state, "node/lib")] })).toEqual([])
  })

  it("a module directory that links elsewhere is not followed", () => {
    const linked = join(root, "linked")
    mkdirSync(join(linked, "bin"), { recursive: true })
    mkdirSync(join(linked, "lib"))
    copyFileSync(cli, join(linked, "bin/node"))
    symlinkSync(join(home, ".ssh"), join(linked, "lib/node_modules"))
    expect(paths({ home: root, execPath: "/none/node", bin: "/bin/sh", path: join(linked, "bin") })).toEqual([join(linked, "bin/node")])
  })

  it("a hidden zone keeps the last word, inside or around a grant", () => {
    expect(paths({ hidden: [prefix] })).toEqual([])
    expect(paths({ hidden: [join(prefix, "lib/node_modules/npm/lib")] })).toEqual([node])
  })
})

describe("visibleBin", () => {
  it("names the real file behind a link that bubblewrap would not show", () => {
    const link = (name: string, to: string): string => {
      const at = join(home, ".agentproto", "links", name)
      mkdirSync(dirname(at), { recursive: true })
      symlinkSync(to, at)
      return at
    }
    // Leads to the granted file itself, not to something below it.
    expect(visibleBin(link("node", node), [node], home)).toBe(node)
    // Leads out of the home.
    expect(visibleBin(link("sh", "/bin/sh"), [], home)).toBe(realpathSync("/bin/sh"))
    // Leads to a file of the home nothing grants: left as it is.
    const closed = link("closed", join(home, SECRETS[0]!))
    expect(visibleBin(closed, [node], home)).toBe(closed)
    // Not in the home, not granted: left as it is.
    expect(visibleBin("/bin/sh", [node], home)).toBe("/bin/sh")
    expect(visibleBin("npx", [node], home)).toBe("npx")
    // A home named with a final slash is the same home.
    expect(visibleBin(join(home, ".agentproto", "links", "sh"), [], `${home}/`)).toBe(realpathSync("/bin/sh"))
    // A home that does not exist does not stop the granted file from being named.
    expect(visibleBin(join(home, ".agentproto", "links", "node"), [node], join(root, "no-home"))).toBe(node)
  })
})

describe("a confined agent on a Node in the home, for real", () => {
  const usable = (): boolean => {
    const backend = resolveCommandSandbox()
    if (!backend || !nodeRuns) return false
    try {
      const [bin, ...args] = backend.wrap(["/bin/sh", "-c", "exit 0"], { workspace: app, extraReadPaths: [], network: "allow" })
      execFileSync(bin!, args, { stdio: "ignore" })
      return true
    } catch {
      return false
    }
  }

  /** Runs `body` with `$HOME` set to the stand-in home, for the confinement too. */
  const inHome = async <T>(body: () => Promise<T>): Promise<T> => {
    const before = process.env.HOME
    process.env.HOME = home
    try {
      return await body()
    } finally {
      process.env.HOME = before
    }
  }

  const launch = async (bin: string, args: string[], over: Partial<WrapAgentCliSpawnOptions> = {}, probe: string[] = []): Promise<string> =>
    inHome(async () => {
      const [b, a] = await wrapAgentCliSpawn(bin, args, {
        mode: "workspace", cwd: app, label: "stand-in", path: childPath, zones: { readOnly: [app], writable: [] }, ...over,
      })
      return new Promise((resolve, reject) => {
        execFile(b, a, { cwd: app, env: { HOME: home, PATH: childPath, PROBE: JSON.stringify(probe) }, timeout: 30_000 }, (err, stdout, stderr) =>
          err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout.trim()))
      })
    })

  it("has a working confinement where one is required", () => {
    if (REQUIRED) expect(usable()).toBe(true)
  })

  it("npx, the installed command and the script all start, and no credential is readable", async ctx => {
    if (!usable()) return ctx.skip()
    const secrets = SECRETS.map(s => join(home, s))
    expect(secrets.every(existsSync)).toBe(true)
    expect(await launch(join(prefix, "bin", "npx"), [])).toBe("npx ran")
    for (const [bin, args] of [[join(npm, "bin", "stand-in-agent"), []], [node, [cli]], [join(home, ".agentproto", "bin", "node"), [cli]]] as const) {
      const out = JSON.parse(await launch(bin, [...args], {}, [...secrets, cli])) as { word: string; read: Record<string, boolean> }
      expect(out.word).toBe("dep loaded")
      expect(out.read).toEqual({ ...Object.fromEntries(secrets.map(s => [s, false])), [cli]: true })
    }
  }, 60_000)

  it("starts when ~/.agentproto is a link to another place, and its credentials stay closed", async ctx => {
    if (!usable()) return ctx.skip()
    const linkedHome = join(root, "home-2")
    const state = join(root, "moved-state")
    mkdirSync(linkedHome)
    renameSync(join(home, ".agentproto"), state)
    symlinkSync(state, join(linkedHome, ".agentproto"))
    symlinkSync(state, join(home, ".agentproto"))
    const before = [home, childPath] as const
    try {
      home = linkedHome
      const at = (p: string): string => join(linkedHome, ".agentproto", p)
      childPath = [at("node/bin"), at("npm/bin"), "/usr/bin", "/bin"].join(delimiter)
      // As the daemon passes them: the real place closed, its program files open again.
      const zones = {
        readOnly: [app, ...["node/bin", "node/lib/node_modules", "npm/bin", "npm/lib/node_modules"].map(p => join(state, p))],
        writable: [], hidden: [state],
      }
      const secrets = [at("config.json"), join(state, "config.json"), join(state, "auth-profiles.json")]
      expect(secrets.every(existsSync)).toBe(true)
      for (const [bin, args] of [[at("npm/bin/stand-in-agent"), []], [at("node/bin/node"), [at("npm/lib/node_modules/stand-in-agent/cli.js")]]] as const) {
        const out = JSON.parse(await launch(bin, [...args], { zones }, secrets)) as { word: string; read: Record<string, boolean> }
        expect(out).toEqual({ word: "dep loaded", read: Object.fromEntries(secrets.map(s => [s, false])) })
      }
    } finally {
      ;[home, childPath] = before
      rmSync(join(home, ".agentproto"))
      renameSync(state, join(home, ".agentproto"))
    }
  }, 60_000)

  it("the grants are read-only", async ctx => {
    if (!usable()) return ctx.skip()
    const target = join(npm, "lib/node_modules/stand-in-agent/added.js")
    await expect(launch(node, ["-e", `require("fs").writeFileSync(${JSON.stringify(target)}, "x")`, cli])).rejects.toThrow()
    expect(existsSync(target)).toBe(false)
  }, 60_000)

  it("`unreadable` closes a granted path again", async ctx => {
    if (!usable()) return ctx.skip()
    const dep = join(npm, "lib/node_modules/stand-in-agent/node_modules/dep")
    await expect(launch(node, [cli], { unreadable: [dep] })).rejects.toThrow(/dep/)
  }, 60_000)

  it("a hidden zone closes a granted path again", async ctx => {
    if (!usable()) return ctx.skip()
    await expect(launch(node, [cli], { zones: { readOnly: [app], writable: [], hidden: [npm] } })).rejects.toThrow()
  }, 60_000)

  it("the runtime reaches the protocol handshake", async ctx => {
    if (!usable()) return ctx.skip()
    await inHome(async () => {
      const runtime = createAgentCliRuntime({
        id: "stand-in", name: "stand-in", description: "Stand-in agent.", version: "1.0.0",
        bin: "npx", bin_args: ["-y", "stand-in-agent@1.0.0", "acp"], protocol: "acp", sandbox: "none",
      } as unknown as AgentCliDefinition)
      const session = await runtime.start({
        cwd: app, env: { HOME: home, PATH: childPath }, fsZones: { readOnly: [app], writable: [] },
      })
      try {
        expect(session.sessionId).toBe("stand-in")
      } finally {
        await session.close()
      }
    })
  }, 60_000)

  // `via` of Claude Code, OpenCode and Codex. Codex also reads the version of a dependency of the installed package.
  for (const via of ["claude-options", "opencode-config", "codex-config"] as const) it(`without built-in tools (${via}): the installed version is read, and it starts`, async ctx => {
    if (!usable()) return ctx.skip()
    const dep = join(npm, "lib/node_modules/stand-in-agent/node_modules/dep/package.json")
    const start = () => createAgentCliRuntime({
      id: "stand-in", name: "stand-in", description: "Stand-in agent.", version: "1.0.0",
      bin: "npx", bin_args: ["-y", "stand-in-agent@1.0.0", "acp"], protocol: "acp", sandbox: "none",
      ...(via === "codex-config" ? { stateHome: { env: "CODEX_HOME", defaultDir: ".codex", share: [], seed: { "config.toml": "" } } } : {}),
      capabilities: { nativeToolsOff: { via, provenOn: { "stand-in-agent": "1.0.0", ...(via === "codex-config" ? { dep: "2.0.0" } : {}) } } },
    } as unknown as AgentCliDefinition).start({
      cwd: app, env: { HOME: home, PATH: childPath }, fsZones: { readOnly: [app], writable: [] }, nativeTools: "none",
    })
    await inHome(async () => {
      put(dep, `{"name":"dep","version":"2.0.0"}`)
      const session = await start()
      try {
        expect(session.sessionId).toBe("stand-in")
      } finally {
        await session.close()
      }
      if (via !== "codex-config") return
      put(dep, `{"name":"dep","version":"2.0.1"}`)
      await expect(start()).rejects.toThrow(/dep 2\.0\.1/)
    })
  }, 60_000)
})
