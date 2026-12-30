/**
 * A confined spawn must not be able to launch a macOS Chrome app bundle: under
 * the profile it aborts in `_RegisterApplication` (no WindowServer) and macOS
 * pops "Google Chrome quit unexpectedly". The profile refuses the exec instead.
 * Real `sandbox-exec` on macOS only, against stand-in bundles the test builds
 * itself (the real Chrome is never launched).
 */
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { buildSeatbeltProfile, type SandboxPolicy } from "../index.js"
import { probeSeatbelt } from "./seatbelt-capability.js"

const bases: string[] = []
afterEach(() => {
  for (const b of bases.splice(0)) rmSync(b, { recursive: true, force: true })
})
function mk(): string {
  const b = realpathSync(mkdtempSync(join(tmpdir(), "chrome-exec-")))
  bases.push(b)
  return b
}
function policy(workspace: string, zones = false): SandboxPolicy {
  return {
    workspace,
    extraReadPaths: [],
    network: "allow",
    ...(zones ? { zones: { hidden: [], readOnly: [], writable: [] } } : {}),
  }
}
function script(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true })
  writeFileSync(path, "#!/bin/sh\necho launched\n")
  chmodSync(path, 0o755)
}

describe("chrome app bundles: profile shape", () => {
  it.each([false, true])("denies exec of the Chrome app bundles (zones=%s)", zones => {
    const profile = buildSeatbeltProfile(policy(mk(), zones))
    expect(profile).toContain("(deny process-exec* (regex #")
    expect(profile).toContain("Google Chrome[^/]*|Chromium")
  })
})

const canRunSeatbelt =
  process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") && probeSeatbelt().supported

describe.skipIf(!canRunSeatbelt)("chrome app bundles: real sandbox-exec", () => {
  function run(p: SandboxPolicy, exe: string): { ok: boolean; out: string; err: string } {
    try {
      const out = execFileSync("/usr/bin/sandbox-exec", ["-p", buildSeatbeltProfile(p), exe], {
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      })
      return { ok: true, out, err: "" }
    } catch (e) {
      const x = e as { stdout?: string; stderr?: string }
      return { ok: false, out: String(x.stdout ?? ""), err: String(x.stderr ?? "") }
    }
  }

  it.each([
    "Google Chrome.app/Contents/MacOS/Google Chrome",
    "Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "Chromium.app/Contents/MacOS/Chromium",
  ])("refuses to exec %s, by its full path", rel => {
    const ws = mk()
    const exe = join(ws, "Applications", rel)
    script(exe)
    expect(execFileSync(exe, { encoding: "utf8" })).toBe("launched\n")
    for (const zones of [false, true]) {
      const r = run(policy(ws, zones), exe)
      expect(r.ok).toBe(false)
      expect(r.out).not.toContain("launched")
    }
  })

  it("still runs chrome-headless-shell and an ordinary binary", () => {
    const ws = mk()
    const shell = join(ws, "chrome-headless-shell-mac-arm64", "chrome-headless-shell")
    script(shell)
    expect(run(policy(ws), shell).out).toBe("launched\n")
    expect(run(policy(ws), "/usr/bin/true").ok).toBe(true)
  })
})
