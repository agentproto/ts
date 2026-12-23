/**
 * `writeScope: "workspace"` closes writes outside the workspace,
 * `extraWritePaths` and the OS scratch dirs. Profile-shape tests everywhere;
 * real `sandbox-exec` runs on macOS only. The refusal is proven on
 * `/var/tmp` (a real path that is NOT one of the scratch dirs `/private/tmp`
 * and `/private/var/folders`), always in a directory the test creates and
 * removes itself.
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
  type SandboxPolicy,
} from "../index.js"
import { probeSeatbelt } from "./seatbelt-capability.js"

const bases: string[] = []
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true })
})

function mk(parent: string, prefix: string): string {
  const b = realpathSync(mkdtempSync(join(parent, prefix)))
  bases.push(b)
  return b
}

function policy(workspace: string, extra: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { workspace, extraReadPaths: [], network: "allow", ...extra }
}

describe("writeScope: profile shape", () => {
  it("closes every write, re-opens scratch dirs, workspace and extraWritePaths, in that order", () => {
    const ws = mk(tmpdir(), "wscope-")
    const extra = mk(tmpdir(), "wscope-extra-")
    const profile = buildSeatbeltProfile(
      policy(ws, { writeScope: "workspace", extraWritePaths: [extra] }),
    )
    const close = profile.indexOf("(deny file-write*)")
    expect(close).toBeGreaterThan(-1)
    for (const scratch of ["/dev", "/private/tmp", "/private/var/folders"]) {
      expect(profile.indexOf(`(allow file-read* file-write* (subpath "${scratch}"))`)).toBeGreaterThan(close)
    }
    expect(profile.indexOf(`(allow file-read* file-write* (subpath "${ws}"))`)).toBeGreaterThan(close)
    expect(profile.indexOf(`(allow file-read* file-write* (subpath "${extra}"))`)).toBeGreaterThan(close)
  })

  it("is inactive by default: no global write deny", () => {
    const ws = mk(tmpdir(), "wscope-")
    expect(buildSeatbeltProfile(policy(ws))).not.toContain("(deny file-write*)")
  })

  it("grants both the real path and the written path when they differ", () => {
    const real = mk(tmpdir(), "wscope-real-")
    const link = join(mk(tmpdir(), "wscope-links-"), "cache")
    symlinkSync(real, link)
    const ws = mk(tmpdir(), "wscope-")
    const profile = buildSeatbeltProfile(
      policy(ws, { writeScope: "workspace", extraWritePaths: [link] }),
    )
    expect(profile).toContain(`(allow file-read* file-write* (subpath "${real}"))`)
    expect(profile).toContain(`(allow file-read* file-write* (subpath "${link}"))`)
  })

  it("bwrap: the argv is identical with or without the scope (only bound paths exist, workspace and extraWritePaths are the only writable ones)", () => {
    const ws = mk(tmpdir(), "wscope-")
    const extra = mk(tmpdir(), "wscope-extra-")
    const a = buildBwrapArgs(["true"], policy(ws, { extraWritePaths: [extra] }))
    const b = buildBwrapArgs(["true"], policy(ws, { extraWritePaths: [extra], writeScope: "workspace" }))
    expect(b).toEqual(a)
    expect(a).toContain("--tmpfs")
    expect(a.join(" ")).toContain(`--bind ${ws} ${ws}`)
    expect(a.join(" ")).toContain(`--bind-try ${extra} ${extra}`)
  })
})

const varTmp = existsSync("/var/tmp") ? realpathSync("/var/tmp") : undefined
const canRunSeatbelt =
  process.platform === "darwin" &&
  existsSync("/usr/bin/sandbox-exec") &&
  varTmp !== undefined &&
  probeSeatbelt().supported

describe.skipIf(!canRunSeatbelt)("writeScope: real sandbox-exec", () => {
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

  function fixture() {
    const ws = mk(tmpdir(), "wscope-ws-")
    const extra = mk(varTmp!, "wscope-extra-")
    const outside = mk(varTmp!, "wscope-outside-")
    return { ws, extra, outside }
  }

  it("scope on: workspace and extraWritePaths writable, a dir outside both (and outside scratch) refused, reads unchanged", () => {
    const { ws, extra, outside } = fixture()
    writeFileSync(join(outside, "readable.txt"), "r")
    const p = policy(ws, { writeScope: "workspace", extraWritePaths: [extra] })
    expect(run(p, `echo ok > '${ws}/a.txt'`)).toBe(true)
    expect(run(p, `echo ok > '${extra}/b.txt'`)).toBe(true)
    expect(run(p, `echo no > '${outside}/c.txt'`)).toBe(false)
    expect(run(p, `mkdir '${outside}/d'`)).toBe(false)
    expect(existsSync(join(outside, "c.txt"))).toBe(false)
    expect(run(p, `cat '${outside}/readable.txt'`)).toBe(true)
    // OS scratch dirs stay writable.
    const scratch = mk(tmpdir(), "wscope-scratch-")
    expect(run(p, `echo ok > '${scratch}/s.txt'`)).toBe(true)
    expect(readFileSync(join(extra, "b.txt"), "utf8")).toBe("ok\n")
  })

  it("scope off: behavior unchanged, the same outside write succeeds", () => {
    const { ws, outside } = fixture()
    expect(run(policy(ws), `echo ok > '${outside}/c.txt'`)).toBe(true)
    expect(existsSync(join(outside, "c.txt"))).toBe(true)
  })

  it("a symlinked grant (cache under another volume reached through a link) is writable via the link and the real path", () => {
    const { ws, extra, outside } = fixture()
    const link = join(mk(tmpdir(), "wscope-links-"), "cache")
    symlinkSync(extra, link)
    const p = policy(ws, { writeScope: "workspace", extraWritePaths: [link] })
    expect(run(p, `echo ok > '${link}/via-link.txt'`)).toBe(true)
    expect(run(p, `echo ok > '${extra}/via-real.txt'`)).toBe(true)
    expect(run(p, `echo no > '${outside}/x.txt'`)).toBe(false)
  })

  it("a symlinked workspace is resolved: writes inside it work", () => {
    const { ws, outside } = fixture()
    const wsLink = join(mk(tmpdir(), "wscope-links-"), "ws")
    symlinkSync(ws, wsLink)
    const p = policy(wsLink, { writeScope: "workspace" })
    expect(run(p, `echo ok > '${wsLink}/a.txt'`)).toBe(true)
    expect(run(p, `echo ok > '${ws}/b.txt'`)).toBe(true)
    expect(run(p, `echo no > '${outside}/x.txt'`)).toBe(false)
  })

  it("a symlink created after launch inside the workspace, pointing at a forbidden dir, does not open it", () => {
    const { ws, outside } = fixture()
    const p = policy(ws, { writeScope: "workspace" })
    // The link is made by the confined process itself, after the profile exists.
    expect(
      run(p, `ln -s '${outside}' '${ws}/escape' && echo no > '${ws}/escape/y.txt'`),
    ).toBe(false)
    expect(existsSync(join(outside, "y.txt"))).toBe(false)
    expect(run(p, `ln -s '${outside}/z.txt' '${ws}/file-escape' && echo no > '${ws}/file-escape'`)).toBe(false)
    expect(existsSync(join(outside, "z.txt"))).toBe(false)
  })

  it("strict (network deny) keeps the scope", () => {
    const { ws, outside } = fixture()
    const p = policy(ws, { writeScope: "workspace", network: "deny" })
    expect(run(p, `echo ok > '${ws}/a.txt'`)).toBe(true)
    expect(run(p, `echo no > '${outside}/c.txt'`)).toBe(false)
  })

  it("the config file stays protected under the scope too", () => {
    const { ws } = fixture()
    mkdirSync(join(ws, ".agentproto"))
    writeFileSync(join(ws, ".agentproto", "command-sandbox.json"), "{}")
    const p = policy(ws, { writeScope: "workspace", extraWritePaths: [ws] })
    expect(run(p, `echo x > '${ws}/.agentproto/command-sandbox.json'`)).toBe(false)
  })
})
