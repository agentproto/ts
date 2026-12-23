/**
 * A confined process must not be able to rewrite the sandbox config
 * (`.agentproto/command-sandbox.json`) that confines the next session or
 * `command_execute` call. Profile-shape tests everywhere; real `sandbox-exec`
 * runs on macOS only. Every path is a temp dir created by the test.
 */
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import {
  buildBwrapArgs,
  buildSeatbeltProfile,
  bwrapSandbox,
  type SandboxPolicy,
} from "../index.js"
import { probeSeatbelt } from "./seatbelt-capability.js"

const bases: string[] = []
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true })
})

function tempBase(): string {
  const b = realpathSync(mkdtempSync(join(tmpdir(), "cfgprot-")))
  bases.push(b)
  return b
}

function policy(workspace: string, extra: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { workspace, extraReadPaths: [], network: "allow", ...extra }
}

describe("config protection: profile shape", () => {
  it("seatbelt: the protection rules are the very last, after extraWritePaths and the network deny", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    mkdirSync(join(ws, ".agentproto"), { recursive: true })
    const profile = buildSeatbeltProfile(
      policy(ws, { extraWritePaths: [base], network: "deny" }),
    )
    const grant = profile.lastIndexOf(`(allow file-read* file-write* (subpath "${base}"))`)
    const netDeny = profile.indexOf("(deny network*)")
    const protect = profile.indexOf(`(deny file-write* (regex #"/\\.agentproto/command-sandbox\\.json$"))`)
    expect(grant).toBeGreaterThan(-1)
    expect(protect).toBeGreaterThan(netDeny)
    expect(profile.slice(protect)).not.toContain("(allow ")
    expect(profile).toContain(
      `(deny file-write* (literal "${join(ws, ".agentproto", "command-sandbox.json")}"))`,
    )
  })

  it("seatbelt: also present for a zoned policy", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    mkdirSync(ws)
    const profile = buildSeatbeltProfile(
      policy(ws, { zones: { readOnly: [], writable: [ws] } }),
    )
    expect(profile).toContain("command-sandbox")
  })

  it("seatbelt: denies creating a missing .agentproto at the workspace root", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    mkdirSync(ws)
    expect(buildSeatbeltProfile(policy(ws))).toContain(
      `(deny file-write-create (literal "${join(ws, ".agentproto")}"))`,
    )
  })

  it("bwrap: existing config file -> dir bound onto itself, file ro-bound on top, after the workspace bind", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    const dir = join(ws, ".agentproto")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "command-sandbox.json"), "{}")
    const args = buildBwrapArgs(["true"], policy(ws))
    const file = join(dir, "command-sandbox.json")
    const wsBind = args.findIndex((a, i) => a === "--bind" && args[i + 1] === ws)
    const fileBind = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === file)
    expect(wsBind).toBeGreaterThan(-1)
    expect(fileBind).toBeGreaterThan(wsBind)
    expect(args.slice(fileBind - 3, fileBind)).toEqual(["--bind", dir, dir])
  })

  it("bwrap: .agentproto without the file -> whole dir read-only; the builder alone adds nothing for a missing dir, wrap() creates it first", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    mkdirSync(join(ws, ".agentproto"), { recursive: true })
    const dir = join(ws, ".agentproto")
    expect(buildBwrapArgs(["true"], policy(ws)).join(" ")).toContain(`--ro-bind ${dir} ${dir}`)
    const ws2 = join(base, "ws2")
    mkdirSync(ws2)
    expect(buildBwrapArgs(["true"], policy(ws2)).join(" ")).not.toContain(".agentproto")
    const wrapped = bwrapSandbox.wrap(["true"], policy(ws2))
    expect(existsSync(join(ws2, ".agentproto"))).toBe(true)
    expect(wrapped.join(" ")).toContain(`--ro-bind ${join(ws2, ".agentproto")} ${join(ws2, ".agentproto")}`)
  })
})

const canRunSeatbelt =
  process.platform === "darwin" &&
  existsSync("/usr/bin/sandbox-exec") &&
  probeSeatbelt().supported

describe.skipIf(!canRunSeatbelt)("config protection: real sandbox-exec", () => {
  function run(p: SandboxPolicy, cmd: string): boolean {
    try {
      execFileSync(
        "/usr/bin/sandbox-exec",
        ["-p", buildSeatbeltProfile(p), "/bin/sh", "-c", cmd],
        { stdio: "pipe" },
      )
      return true
    } catch {
      return false
    }
  }

  function fixture(withFile = true) {
    const base = tempBase()
    const ws = join(base, "ws")
    const dir = join(ws, ".agentproto")
    mkdirSync(dir, { recursive: true })
    if (withFile) writeFileSync(join(dir, "command-sandbox.json"), '{"mode":"strict"}')
    return { base, ws, dir, file: join(dir, "command-sandbox.json") }
  }

  const modes: SandboxPolicy["network"][] = ["allow", "deny"]
  for (const network of modes) {
    it(`refuses modify, delete, chmod, hard link and rename of the config (${network} network)`, () => {
      const { ws, dir, file, base } = fixture()
      const p = policy(ws, { network })
      expect(run(p, `echo '{}' > '${file}'`)).toBe(false)
      expect(run(p, `echo '{}' >> '${file}'`)).toBe(false)
      expect(run(p, `rm '${file}'`)).toBe(false)
      expect(run(p, `chmod 000 '${file}'`)).toBe(false)
      expect(run(p, `ln '${file}' '${ws}/hard'`)).toBe(false)
      expect(run(p, `mv '${file}' '${ws}/elsewhere.json'`)).toBe(false)
      expect(run(p, `echo '{}' > '${ws}/new.json' && mv '${ws}/new.json' '${file}'`)).toBe(false)
      expect(run(p, `ln -sf /dev/null '${file}'`)).toBe(false)
      expect(readFileSync(file, "utf8")).toBe('{"mode":"strict"}')
      expect(existsSync(`${ws}/hard`)).toBe(false)
      expect(run(p, `mv '${dir}' '${ws}/moved'`)).toBe(false)
      expect(run(p, `rm -r '${dir}'`)).toBe(false)
      expect(run(p, `mv '${ws}' '${base}/ws2'`)).toBe(false)
      expect(run(p, `mv '${base}' '${base}-moved'`)).toBe(false)
      expect(existsSync(file)).toBe(true)
    })
  }

  it("refuses replacing .agentproto with another directory", () => {
    const { ws, dir, file } = fixture()
    const p = policy(ws)
    mkdirSync(join(ws, "evil"))
    writeFileSync(join(ws, "evil", "command-sandbox.json"), '{"mode":"off"}')
    // `mv` would move evil INTO the existing dir; rename(2) replaces it.
    const rename = (a: string, b: string) =>
      `'${process.execPath}' -e 'require("fs").renameSync(process.argv[1], process.argv[2])' '${a}' '${b}'`
    expect(run(p, rename(`${ws}/evil`, dir))).toBe(false)
    expect(run(p, `${rename(dir, `${ws}/old`)} && ${rename(`${ws}/evil`, dir)}`)).toBe(false)
    expect(readFileSync(file, "utf8")).toBe('{"mode":"strict"}')
  })

  it("refuses creating the config when it does not exist yet, even via a directory rename", () => {
    const { ws, dir, file } = fixture(false)
    const p = policy(ws)
    expect(run(p, `echo '{}' > '${file}'`)).toBe(false)
    expect(existsSync(file)).toBe(false)
    const ws2 = fixture(false)
    rmSync(ws2.dir, { recursive: true })
    mkdirSync(join(ws2.ws, "evil"))
    writeFileSync(join(ws2.ws, "evil", "command-sandbox.json"), "{}")
    expect(run(policy(ws2.ws), `mv '${ws2.ws}/evil' '${ws2.dir}'`)).toBe(false)
    expect(run(policy(ws2.ws), `mkdir '${ws2.dir}'`)).toBe(false)
    expect(existsSync(ws2.dir)).toBe(false)
    expect(existsSync(dir)).toBe(true)
  })

  it("an extraWritePaths grant that contains the config does not re-open it", () => {
    const { ws, base, file } = fixture()
    const p = policy(ws, { extraWritePaths: [base, ws] })
    expect(run(p, `echo '{}' > '${file}'`)).toBe(false)
    expect(run(p, `echo ok > '${base}/other.txt'`)).toBe(true)
  })

  it("covers a .agentproto that is a symlink to a real directory elsewhere (real path is what Seatbelt judges)", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    const real = join(base, "real-config")
    mkdirSync(ws)
    mkdirSync(real)
    writeFileSync(join(real, "command-sandbox.json"), '{"mode":"strict"}')
    symlinkSync(real, join(ws, ".agentproto"))
    const p = policy(ws, { extraWritePaths: [real] })
    expect(run(p, `echo '{}' > '${ws}/.agentproto/command-sandbox.json'`)).toBe(false)
    expect(run(p, `echo '{}' > '${real}/command-sandbox.json'`)).toBe(false)
    expect(run(p, `rm '${ws}/.agentproto'`)).toBe(false)
    expect(readFileSync(join(real, "command-sandbox.json"), "utf8")).toBe('{"mode":"strict"}')
  })

  it("a symlink created inside the workspace pointing at the config does not open it", () => {
    const { ws, file } = fixture()
    const p = policy(ws)
    expect(run(p, `ln -s '${file}' '${ws}/link' && echo '{}' > '${ws}/link'`)).toBe(false)
    expect(readFileSync(file, "utf8")).toBe('{"mode":"strict"}')
  })

  it("keeps everything else writable: workspace files, other files in .agentproto, new sub-directories", () => {
    const { ws, dir } = fixture()
    const p = policy(ws)
    expect(run(p, `echo ok > '${ws}/a.txt'`)).toBe(true)
    expect(run(p, `echo ok > '${dir}/other.json'`)).toBe(true)
    expect(run(p, `mkdir '${ws}/sub' && echo ok > '${ws}/sub/b.txt' && rm '${ws}/sub/b.txt'`)).toBe(true)
    expect(run(p, `rm '${dir}/other.json'`)).toBe(true)
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("ok\n")
  })

  it("a workspace without .agentproto still lets the session create other directories", () => {
    const { ws } = fixture(false)
    rmSync(join(ws, ".agentproto"), { recursive: true })
    expect(run(policy(ws), `mkdir '${ws}/.other' && echo ok > '${ws}/.other/x'`)).toBe(true)
  })
})

const canRunBwrap =
  process.platform === "linux" &&
  ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"].some(p => existsSync(p)) &&
  (() => {
    try {
      const w = bwrapSandbox.wrap(["true"], policy(tempBase()))
      execFileSync(w[0]!, w.slice(1), { stdio: "pipe" })
      return true
    } catch {
      return false
    }
  })()
if (!canRunBwrap) console.warn("[skip] bwrap end-to-end config protection: no usable bwrap on this host")

describe.runIf(canRunBwrap)("config protection: real bwrap", () => {
  function run(p: SandboxPolicy, cmd: string): boolean {
    const w = bwrapSandbox.wrap(["/bin/sh", "-c", cmd], p)
    try {
      execFileSync(w[0]!, w.slice(1), { stdio: "pipe" })
      return true
    } catch {
      return false
    }
  }

  it("refuses modify, delete, rename and directory rename of an existing config; the rest stays writable", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    const dir = join(ws, ".agentproto")
    const file = join(dir, "command-sandbox.json")
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, '{"mode":"strict"}')
    const p = policy(ws)
    expect(run(p, `echo '{}' > '${file}'`)).toBe(false)
    expect(run(p, `rm '${file}'`)).toBe(false)
    expect(run(p, `mv '${file}' '${ws}/moved.json'`)).toBe(false)
    expect(run(p, `mv '${dir}' '${ws}/moved'`)).toBe(false)
    expect(run(p, `rm -r '${dir}'`)).toBe(false)
    expect(readFileSync(file, "utf8")).toBe('{"mode":"strict"}')
    expect(run(p, `echo ok > '${ws}/a.txt'`)).toBe(true)
    expect(run(p, `echo ok > '${dir}/other.json'`)).toBe(true)
  })

  it("a fresh workspace (no .agentproto): the config cannot be created", () => {
    const base = tempBase()
    const ws = join(base, "ws")
    mkdirSync(ws)
    const p = policy(ws)
    expect(run(p, `mkdir -p '${ws}/.agentproto' && echo '{}' > '${ws}/.agentproto/command-sandbox.json'`)).toBe(false)
    expect(existsSync(join(ws, ".agentproto", "command-sandbox.json"))).toBe(false)
    expect(run(p, `echo ok > '${ws}/a.txt'`)).toBe(true)
  })
})
