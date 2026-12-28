/**
 * Linux secret backend of `token-store.ts` (issue #2061). Two paths:
 *   - libsecret (`secret-tool`) when a Secret Service answers;
 *   - a 0600 file fallback for headless hosts (no D-Bus / keyring daemon).
 *
 * The libsecret path is exercised against a fake runner (no real keyring);
 * the file fallback runs for real against a temp HOME so the 0600 mode and
 * the read/write/delete round trip are truly checked. No secret ever reaches
 * the notice or the test output.
 */

import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, expect, vi } from "vitest"

import {
  deleteLinuxToken,
  detectLinuxSecretBackend,
  linuxFile,
  linuxFileDir,
  hasLinuxToken,
  readLinuxToken,
  writeLinuxToken,
  type LinuxTokenDeps,
} from "../linux-token-store.js"

function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "agentproto-linux-secret-"))
}

/** A working Secret Service: `lookup` misses (exit 1, no stderr), `store`
 *  records the stdin secret, `clear` always succeeds. */
function fakeKeyring() {
  const stored = new Map<string, string>()
  const key = (args: string[]) => {
    const i = args.indexOf("service")
    const j = args.indexOf("account")
    return `${args[i + 1] ?? ""}\u0000${args[j + 1] ?? ""}`
  }
  const runSecretTool = vi.fn(async (args: string[], input?: string) => {
    const verb = args[0]
    if (verb === "lookup") {
      const v = stored.get(key(args))
      if (v === undefined) {
        throw Object.assign(new Error("no secret"), { code: 1, stderr: "" })
      }
      return { stdout: `${v}\n` }
    }
    if (verb === "store") {
      stored.set(key(args), input ?? "")
      return { stdout: "" }
    }
    if (verb === "clear") {
      stored.delete(key(args))
      return { stdout: "" }
    }
    throw Object.assign(new Error("bad verb"), { code: 2, stderr: "usage" })
  })
  const deps: LinuxTokenDeps = { runSecretTool, notice: () => {} }
  return { deps, stored, runSecretTool }
}

/** No Secret Service: every call fails like a missing binary. */
function noKeyringDeps(notice = vi.fn()): LinuxTokenDeps & { notice: ReturnType<typeof vi.fn> } {
  return {
    home: tempHome(),
    runSecretTool: async () => {
      throw Object.assign(new Error("spawn secret-tool ENOENT"), { code: "ENOENT" })
    },
    notice,
  }
}

describe("detectLinuxSecretBackend", () => {
  it("is libsecret when the service answers (lookup exit 1, no stderr)", async () => {
    expect(await detectLinuxSecretBackend(fakeKeyring().deps)).toBe("libsecret")
  })

  it("is libsecret when the service answers with a match (exit 0)", async () => {
    const deps: LinuxTokenDeps = { runSecretTool: async () => ({ stdout: "x" }) }
    expect(await detectLinuxSecretBackend(deps)).toBe("libsecret")
  })

  it("falls back to file when secret-tool is missing or the bus is down", async () => {
    expect(await detectLinuxSecretBackend(noKeyringDeps())).toBe("file")
    const busDown: LinuxTokenDeps = {
      runSecretTool: async () => {
        throw Object.assign(new Error("Cannot autolaunch D-Bus"), { code: 1, stderr: "Cannot autolaunch D-Bus without X11 $DISPLAY" })
      },
    }
    expect(await detectLinuxSecretBackend(busDown)).toBe("file")
  })
})

describe("libsecret backend (fake keyring)", () => {
  it("write then read round-trips the secret, delete removes it", async () => {
    const { deps, stored } = fakeKeyring()
    await writeLinuxToken("svc", "acct", "tok-1", deps)
    expect(stored.size).toBe(1)
    await expect(readLinuxToken("svc", "acct", deps)).resolves.toBe("tok-1")
    await expect(deleteLinuxToken("svc", "acct", deps)).resolves.toBe(true)
    await expect(readLinuxToken("svc", "acct", deps)).resolves.toBeUndefined()
    // `secret-tool clear` exits 0 even on a miss; the contract is still
    // "true only when an entry existed".
    await expect(deleteLinuxToken("svc", "acct", deps)).resolves.toBe(false)
  })

  it("a refused delete throws instead of passing for a missing entry", async () => {
    const { deps, runSecretTool } = fakeKeyring()
    await writeLinuxToken("svc", "acct", "fake", deps)
    const real = runSecretTool.getMockImplementation()!
    runSecretTool.mockImplementation(async (args, input) => {
      if (args[0] === "clear") throw Object.assign(new Error("x"), { code: 1, stderr: "Cannot unlock the collection" })
      return real(args, input)
    })
    await expect(deleteLinuxToken("svc", "acct", deps)).rejects.toThrow(/cannot delete.*unlock/)
  })
})

describe("file fallback (real fs, temp HOME)", () => {
  it("stores 0600 under ~/.agentproto/keychain-file, round-trips, deletes", async () => {
    const deps = noKeyringDeps()
    try {
      await writeLinuxToken("svc", "acct", "plain-secret", deps)
      const file = linuxFile("svc", "acct", deps)
      expect(file.startsWith(linuxFileDir(deps))).toBe(true)
      // Owner-only file: no group/other bits at all.
      expect(statSync(file).mode & 0o777).toBe(0o600)

      await expect(readLinuxToken("svc", "acct", deps)).resolves.toBe("plain-secret")
      await expect(deleteLinuxToken("svc", "acct", deps)).resolves.toBe(true)
      await expect(readLinuxToken("svc", "acct", deps)).resolves.toBeUndefined()
      // A second delete of an absent entry is false, not an error.
      await expect(deleteLinuxToken("svc", "acct", deps)).resolves.toBe(false)
    } finally {
      rmSync(deps.home!, { recursive: true, force: true })
    }
  })

  it("re-chmods 0600 on overwrite (an existing file keeps its old mode otherwise)", async () => {
    const deps = noKeyringDeps()
    try {
      const file = linuxFile("svc", "acct", deps)
      await writeLinuxToken("svc", "acct", "a", deps)
      const { chmodSync } = await import("node:fs")
      chmodSync(file, 0o644)
      await writeLinuxToken("svc", "acct", "b", deps)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      await expect(readLinuxToken("svc", "acct", deps)).resolves.toBe("b")
    } finally {
      rmSync(deps.home!, { recursive: true, force: true })
    }
  })

  it("replaces a pre-existing 0644 file safely (new 0600 file, old content never rewritten in place) and tightens the directory to 0700", async () => {
    const deps = noKeyringDeps()
    try {
      const file = linuxFile("svc", "acct", deps)
      const { chmodSync, mkdirSync, writeFileSync } = await import("node:fs")
      mkdirSync(linuxFileDir(deps), { recursive: true, mode: 0o755 })
      chmodSync(linuxFileDir(deps), 0o755)
      writeFileSync(file, JSON.stringify({ v: "old-permissive-value" }), { mode: 0o644 })
      chmodSync(file, 0o644)
      const oldInode = statSync(file).ino

      await writeLinuxToken("svc", "acct", "new-secret", deps)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(statSync(linuxFileDir(deps)).mode & 0o777).toBe(0o700)
      expect(statSync(file).ino).not.toBe(oldInode)
      await expect(readLinuxToken("svc", "acct", deps)).resolves.toBe("new-secret")
    } finally {
      rmSync(deps.home!, { recursive: true, force: true })
    }
  })

  it("uses a forced backend explicitly and never falls back when it is unavailable", async () => {
    const home = tempHome()
    const keyring = fakeKeyring()
    const deps: LinuxTokenDeps = { ...keyring.deps, home, notice: () => {} }
    try {
      // A live Secret Service exists, but the frozen backend is the file.
      await writeLinuxToken("svc", "acct", "file-secret", { ...deps, backend: "file" })
      const file = linuxFile("svc", "acct", deps)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      await expect(readLinuxToken("svc", "acct", { ...deps, backend: "file" })).resolves.toBe("file-secret")
      await expect(readLinuxToken("svc", "acct", deps)).resolves.toBeUndefined()
      await expect(deleteLinuxToken("svc", "acct", { ...deps, backend: "file" })).resolves.toBe(true)
      expect(existsSync(file)).toBe(false)

      // No Secret Service, frozen backend libsecret: refuse, no file fallback.
      const noKeyring = noKeyringDeps()
      try {
        await expect(
          writeLinuxToken("svc2", "acct2", "libsecret-required", { ...noKeyring, backend: "libsecret" }),
        ).rejects.toThrow()
        expect(existsSync(linuxFile("svc2", "acct2", noKeyring))).toBe(false)
      } finally {
        rmSync(noKeyring.home!, { recursive: true, force: true })
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it("shows the plaintext notice once, never carrying the secret", async () => {
    const deps = noKeyringDeps()
    try {
      await writeLinuxToken("svc", "acct", "super-secret-value", deps)
      await writeLinuxToken("svc", "other", "another-secret", deps)
      expect(deps.notice).toHaveBeenCalledTimes(1)
      const shown = String(deps.notice.mock.calls[0]?.[0] ?? "")
      expect(shown).toContain("0600 file")
      expect(shown).not.toContain("super-secret-value")
      expect(shown).not.toContain("another-secret")
    } finally {
      rmSync(deps.home!, { recursive: true, force: true })
    }
  })
})

describe("hasLinuxToken", () => {
  const failing = (error: object) => ({
    home: "/nonexistent",
    runSecretTool: async (args: string[]) => {
      if (args.includes("agentproto-probe")) return { stdout: "" }
      throw Object.assign(new Error("x"), error)
    },
  })

  it("tells a missing entry from a Secret Service that cannot answer", async () => {
    await expect(hasLinuxToken("svc", "acct", failing({ code: 1, stderr: "" }))).resolves.toBe(false)
    await expect(hasLinuxToken("svc", "acct", failing({ code: 1, stderr: "locked" }))).rejects.toThrow(/locked/)
  })
})
