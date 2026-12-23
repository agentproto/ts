/**
 * `policy.unreadable`: paths denied for read and write whatever else opens
 * them (built-in toolchain reads, `extraReadPaths`, the workspace). Profile
 * shape everywhere; real `sandbox-exec` on macOS only, in directories the
 * tests create themselves. The keychain case uses a throw-away keychain made
 * with a fake secret inside the test's own directory: the login keychain and
 * the keychain search list are never touched.
 */
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { buildBwrapArgs, buildSeatbeltProfile, type SandboxPolicy } from "../index.js"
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

describe("unreadable: profile shape", () => {
  it("seatbelt: denies read+write after every grant (extra reads, extra writes, workspace), real path and given path", () => {
    const ws = mk(tmpdir(), "unr-ws-")
    const secret = mk(tmpdir(), "unr-secret-")
    const link = join(mk(tmpdir(), "unr-links-"), "gh")
    symlinkSync(secret, link)
    const profile = buildSeatbeltProfile(
      policy(ws, { extraReadPaths: [secret], extraWritePaths: [secret], unreadable: [link], network: "deny" }),
    )
    const lastGrant = profile.lastIndexOf(`(allow file-read* file-write* (subpath "${secret}"))`)
    const denyReal = profile.indexOf(`(deny file-read* file-write* (subpath "${secret}"))`)
    const denyLink = profile.indexOf(`(deny file-read* file-write* (subpath "${link}"))`)
    expect(lastGrant).toBeGreaterThan(-1)
    expect(denyReal).toBeGreaterThan(lastGrant)
    expect(denyLink).toBeGreaterThan(lastGrant)
  })

  it("is inactive by default: no deny for any extra path", () => {
    const ws = mk(tmpdir(), "unr-ws-")
    const extra = mk(tmpdir(), "unr-extra-")
    const profile = buildSeatbeltProfile(policy(ws, { extraReadPaths: [extra] }))
    expect(profile).not.toContain(`(deny file-read* file-write* (subpath "${extra}"))`)
  })

  it("bwrap: the config protection binds come BEFORE the unreadable mounts, so a closed .agentproto stays closed", () => {
    const ws = mk(tmpdir(), "unr-ws-")
    const dir = join(ws, ".agentproto")
    mkdirSync(dir)
    writeFileSync(join(dir, "command-sandbox.json"), "{}")
    const args = buildBwrapArgs(["true"], policy(ws, { unreadable: [dir] }))
    const cfgBind = args.findIndex((a, i) => a === "--bind" && args[i + 1] === dir)
    const closed = args.findIndex((a, i) => a === "--tmpfs" && args[i + 1] === dir)
    expect(cfgBind).toBeGreaterThan(-1)
    expect(closed).toBeGreaterThan(cfgBind)
  })

  it("bwrap: an existing dir gets an empty tmpfs, a file /dev/null, a missing path nothing, all after the binds", () => {
    const ws = mk(tmpdir(), "unr-ws-")
    const dir = mk(tmpdir(), "unr-dir-")
    const file = join(dir, "token")
    writeFileSync(file, "x")
    const args = buildBwrapArgs(["true"], policy(ws, { extraReadPaths: [dir], unreadable: [dir, file, join(dir, "absent")] }))
    const last = args.lastIndexOf("--ro-bind-try")
    const tmpfsAt = args.findIndex((a, i) => a === "--tmpfs" && args[i + 1] === dir)
    const nullAt = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === "/dev/null" && args[i + 2] === file)
    expect(tmpfsAt).toBeGreaterThan(last)
    expect(nullAt).toBeGreaterThan(last)
    expect(args.join(" ")).not.toContain("absent")
  })
})

const canRunSeatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && probeSeatbelt().supported

describe.skipIf(!canRunSeatbelt)("unreadable: real sandbox-exec", () => {
  function run(p: SandboxPolicy, cmd: string): { ok: boolean; out: string } {
    try {
      const out = execFileSync("/usr/bin/sandbox-exec", ["-p", buildSeatbeltProfile(p), "/bin/sh", "-c", cmd], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      })
      return { ok: true, out }
    } catch (e) {
      return { ok: false, out: String((e as { stderr?: string }).stderr ?? "") }
    }
  }

  function fixture() {
    const ws = mk(tmpdir(), "unr-ws-")
    writeFileSync(join(ws, "inside.txt"), "workspace-ok")
    const closed = mk(tmpdir(), "unr-closed-")
    writeFileSync(join(closed, "secret.txt"), "FAKE-SECRET")
    return { ws, closed }
  }

  it("closes the directory for read and write even when extraReadPaths and extraWritePaths open it; the workspace still reads", () => {
    const { ws, closed } = fixture()
    const open = policy(ws, { extraReadPaths: [closed], extraWritePaths: [closed] })
    expect(run(open, `cat '${closed}/secret.txt'`).out).toBe("FAKE-SECRET")
    const shut = policy(ws, { extraReadPaths: [closed], extraWritePaths: [closed], unreadable: [closed] })
    expect(run(shut, `cat '${closed}/secret.txt'`).ok).toBe(false)
    expect(run(shut, `ls '${closed}'`).ok).toBe(false)
    expect(run(shut, `echo x > '${closed}/new.txt'`).ok).toBe(false)
    expect(existsSync(join(closed, "new.txt"))).toBe(false)
    expect(run(shut, `cat '${ws}/inside.txt'`).out).toBe("workspace-ok")
  })

  it("covers both a symlink and its target", () => {
    const { ws, closed } = fixture()
    const link = join(mk(tmpdir(), "unr-links-"), "gh")
    symlinkSync(closed, link)
    // Closing the link closes the target...
    expect(run(policy(ws, { unreadable: [link] }), `cat '${closed}/secret.txt'`).ok).toBe(false)
    expect(run(policy(ws, { unreadable: [link] }), `cat '${link}/secret.txt'`).ok).toBe(false)
    // ...and closing the target closes the link.
    expect(run(policy(ws, { unreadable: [closed] }), `cat '${link}/secret.txt'`).ok).toBe(false)
  })

  it("a path that does not exist at launch is denied if something creates it later (macOS matches by path at access time)", () => {
    const { ws } = fixture()
    const later = join(mk(tmpdir(), "unr-later-"), "not-yet")
    const p = policy(ws, { extraWritePaths: [later], unreadable: [later] })
    expect(run(p, `mkdir '${later}'`).ok).toBe(false)
    expect(existsSync(later)).toBe(false)
  })

  it("keychain: a fake secret in a throw-away keychain is readable without the closure and not with it", () => {
    const { ws } = fixture()
    const kcDir = mk(tmpdir(), "unr-kc-")
    const kc = join(kcDir, "test.keychain-db")
    const sec = (...a: string[]) => execFileSync("/usr/bin/security", a, { stdio: "pipe", encoding: "utf8" })
    try {
      sec("create-keychain", "-p", "pw", kc)
      sec("unlock-keychain", "-p", "pw", kc)
      sec("add-generic-password", "-a", "unr-account", "-s", "unr-service", "-w", "FAKE-KEYCHAIN-SECRET", kc)
    } catch {
      return // no usable keychain tooling in this environment
    }
    const read = `/usr/bin/security find-generic-password -a unr-account -s unr-service -w '${kc}'`
    const open = policy(ws, { extraReadPaths: [kcDir] })
    expect(run(open, read).out.trim()).toBe("FAKE-KEYCHAIN-SECRET")
    const shut = policy(ws, { extraReadPaths: [kcDir], unreadable: [kcDir] })
    const denied = run(shut, read)
    expect(denied.ok).toBe(false)
    expect(denied.out).not.toContain("FAKE-KEYCHAIN-SECRET")
  })
})
