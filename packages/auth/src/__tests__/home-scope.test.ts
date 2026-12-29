/**
 * Credential slots are scoped per AGENTPROTO_HOME. Everything here runs against
 * in-memory fakes (a fake Secret Service, a mocked `security` CLI, a MemoryStore):
 * nothing touches a real key store.
 */

import { mkdtempSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }))
vi.mock("node:child_process", () => ({ execFile: execFileMock }))

import { homeScopeSuffix, scopedService } from "../home-scope.js"
import {
  deleteLinuxToken,
  hasLinuxToken,
  readLinuxToken,
  writeLinuxToken,
  type LinuxTokenDeps,
} from "../linux-token-store.js"
import {
  AuthProfileValidationError,
  createAuthProfile,
  type ProfileProvisionDeps,
} from "../profile-provision.js"
import type { AuthProfile } from "../profile-types.js"
import { MemoryStore } from "../store/memory-store.js"
import type { CredentialStore, StoreRef } from "../store/types.js"
import { deleteKeychainToken, hasKeychainToken, readKeychainToken, writeKeychainToken } from "../token-store.js"

const realHome = process.env.AGENTPROTO_HOME
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")

function useHome(dir: string | undefined): void {
  if (dir === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = dir
}
const tempDir = (): string => mkdtempSync(join(tmpdir(), "agentproto-home-scope-"))

afterEach(() => {
  useHome(realHome)
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform)
})

describe("homeScopeSuffix", () => {
  it("is absent for the default home, set or not", () => {
    expect(homeScopeSuffix({})).toBeUndefined()
    expect(homeScopeSuffix({ AGENTPROTO_HOME: join(homedir(), ".agentproto") })).toBeUndefined()
    expect(scopedService("agentproto.auth.openrouter", {})).toBe("agentproto.auth.openrouter")
  })

  it("gives two different homes two different slots, and one home always the same one", () => {
    const a = tempDir()
    const b = tempDir()
    const slotA = scopedService("agentproto.auth.openrouter", { AGENTPROTO_HOME: a })
    expect(slotA).not.toBe("agentproto.auth.openrouter")
    expect(slotA).toMatch(/^agentproto\.auth\.openrouter\.home-[0-9a-f]{12}$/)
    expect(scopedService("agentproto.auth.openrouter", { AGENTPROTO_HOME: a })).toBe(slotA)
    expect(scopedService("agentproto.auth.openrouter", { AGENTPROTO_HOME: b })).not.toBe(slotA)
  })

  it("follows the real path, so a link to a home is that home", () => {
    const real = tempDir()
    const link = join(tempDir(), "link")
    symlinkSync(real, link)
    expect(homeScopeSuffix({ AGENTPROTO_HOME: link })).toBe(homeScopeSuffix({ AGENTPROTO_HOME: real }))
  })

  it("does not change once the directory is created", () => {
    const parent = tempDir()
    const dir = join(parent, "not-yet")
    const before = homeScopeSuffix({ AGENTPROTO_HOME: dir })
    symlinkSync(parent, join(tempDir(), "unused"))
    expect(homeScopeSuffix({ AGENTPROTO_HOME: dir })).toBe(before)
  })
})

describe("macOS key store", () => {
  /** A fake `security`: items keyed by service+account; records every call. */
  function fakeSecurity(seed: Record<string, string> = {}) {
    const items = new Map(Object.entries(seed))
    const calls: string[][] = []
    execFileMock.mockImplementation((_cmd: string, args: string[], ...rest: unknown[]) => {
      const cb = rest[rest.length - 1] as (e: unknown, o?: unknown, s?: string) => void
      const flag = (name: string) => args[args.indexOf(name) + 1]
      let stdin = ""
      const run = (verb: string, svc: string | undefined, acct: string | undefined, token?: string) => {
        calls.push([verb, svc ?? ""])
        const k = `${svc}\u0000${acct}`
        if (verb === "add-generic-password") {
          items.set(k, token ?? "")
          return cb(null, { stdout: "" }, "")
        }
        if (verb === "delete-generic-password") {
          return items.delete(k) ? cb(null, { stdout: "" }, "") : cb(Object.assign(new Error("nf"), { code: 44, stderr: "" }), "", "")
        }
        const v = items.get(k)
        return v === undefined ? cb(Object.assign(new Error("nf"), { code: 44, stderr: "" }), "", "") : cb(null, { stdout: `${v}\n` }, "")
      }
      if (args[0] === "-i") {
        queueMicrotask(() => {
          const m = /-s "([^"]*)" -a "([^"]*)".* -w "([^"]*)"/.exec(stdin)
          run("add-generic-password", m?.[1], m?.[2], m?.[3])
        })
        return { stdin: { on: () => {}, end: (t: string) => void (stdin += t) } }
      }
      queueMicrotask(() => run(args[0]!, flag("-s"), flag("-a"), flag("-w")))
      return undefined
    })
    return { items, calls }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true })
  })

  it("the default home keeps the bare service name", async () => {
    useHome(undefined)
    const { items } = fakeSecurity()
    await writeKeychainToken("agentproto.auth.openrouter", "acct", "tok")
    expect([...items.keys()]).toEqual(["agentproto.auth.openrouter\u0000acct"])
  })

  it("another home writes, tests and deletes its own service, never the shared one", async () => {
    const shared = "agentproto.auth.openrouter\u0000acct"
    const { items, calls } = fakeSecurity({ [shared]: "main-secret" })
    useHome(tempDir())
    const own = `${scopedService("agentproto.auth.openrouter")}\u0000acct`

    await writeKeychainToken("agentproto.auth.openrouter", "acct", "other-secret")
    expect(items.get(shared)).toBe("main-secret")
    expect(items.get(own)).toBe("other-secret")

    await deleteKeychainToken("agentproto.auth.openrouter", "acct")
    expect(items.has(own)).toBe(false)
    expect(items.get(shared)).toBe("main-secret")

    const writes = calls.filter(([verb]) => verb !== "find-generic-password")
    expect(writes.every(([, svc]) => svc !== "agentproto.auth.openrouter")).toBe(true)
  })

  it("another home still reads a shared slot that one of its profiles records, but never deletes it", async () => {
    const shared = "agentproto.auth.openrouter\u0000acct"
    const { items } = fakeSecurity({ [shared]: "main-secret" })
    useHome(tempDir())
    expect(await readKeychainToken("agentproto.auth.openrouter", "acct")).toBe("main-secret")
    expect(await hasKeychainToken("agentproto.auth.openrouter", "acct")).toBe(true)
    expect(await hasKeychainToken("agentproto.auth.openrouter", "acct", { ownSlotOnly: true })).toBe(false)
    expect(await deleteKeychainToken("agentproto.auth.openrouter", "acct")).toBe(false)
    expect(items.get(shared)).toBe("main-secret")
  })

  it("its own slot wins over the shared one once written", async () => {
    fakeSecurity({ "agentproto.auth.openrouter\u0000acct": "main-secret" })
    useHome(tempDir())
    await writeKeychainToken("agentproto.auth.openrouter", "acct", "other-secret")
    expect(await readKeychainToken("agentproto.auth.openrouter", "acct")).toBe("other-secret")
  })
})

describe("Linux Secret Service", () => {
  function fakeKeyring(seed: Record<string, string> = {}) {
    const stored = new Map(Object.entries(seed))
    const key = (args: string[]) => `${args[args.indexOf("service") + 1]}\u0000${args[args.indexOf("account") + 1]}`
    const deps: LinuxTokenDeps = {
      notice: () => {},
      runSecretTool: async (args, input) => {
        if (args[0] === "lookup") {
          const v = stored.get(key(args))
          if (v === undefined) throw Object.assign(new Error("none"), { code: 1, stderr: "" })
          return { stdout: `${v}\n` }
        }
        if (args[0] === "store") stored.set(key(args), input ?? "")
        if (args[0] === "clear") stored.delete(key(args))
        return { stdout: "" }
      },
    }
    return { stored, deps }
  }

  it("another home keeps its writes and deletes in its own service", async () => {
    const shared = "agentproto.auth.openrouter\u0000acct"
    const { stored, deps } = fakeKeyring({ [shared]: "main-secret" })
    useHome(tempDir())
    await writeLinuxToken("agentproto.auth.openrouter", "acct", "other-secret", deps)
    expect(stored.get(shared)).toBe("main-secret")
    expect(await readLinuxToken("agentproto.auth.openrouter", "acct", deps)).toBe("other-secret")
    expect(await deleteLinuxToken("agentproto.auth.openrouter", "acct", deps)).toBe(true)
    expect(stored.get(shared)).toBe("main-secret")
    // The shared slot stays readable, never owned.
    expect(await readLinuxToken("agentproto.auth.openrouter", "acct", deps)).toBe("main-secret")
    expect(await hasLinuxToken("agentproto.auth.openrouter", "acct", { ...deps, ownSlotOnly: true })).toBe(false)
  })

  it("the default home keeps the bare service name", async () => {
    useHome(undefined)
    const { stored, deps } = fakeKeyring()
    await writeLinuxToken("agentproto.auth.openrouter", "acct", "tok", deps)
    expect([...stored.keys()]).toEqual(["agentproto.auth.openrouter\u0000acct"])
  })
})

describe("createAuthProfile never replaces a stored credential by accident", () => {
  function setup(store: CredentialStore = new MemoryStore(), seed: AuthProfile[] = []) {
    const profiles = new Map(seed.map(p => [p.id, p]))
    const deps: ProfileProvisionDeps = {
      store,
      getProfile: async id => profiles.get(id),
      listProfiles: async () => [...profiles.values()],
      addProfile: async p => void profiles.set(p.id, p),
      removeProfile: async id => profiles.delete(id),
    }
    return { deps, profiles, store }
  }
  const input = { id: "or", endpoint: "openrouter", method: "api-key" as const, credential: "new-secret" }

  it("refuses a derived slot that is already occupied and leaves it untouched", async () => {
    const { deps, store, profiles } = setup()
    await store.write({ path: "agentproto.auth.openrouter" }, { value: "old-secret", kind: "pat" })
    const err = await createAuthProfile(input, deps).catch(e => e)
    expect(err).toBeInstanceOf(AuthProfileValidationError)
    expect(String(err.message)).toContain("agentproto.auth.openrouter")
    expect(String(err.message)).not.toContain("old-secret")
    expect(String(err.message)).not.toContain("new-secret")
    expect((await store.read({ path: "agentproto.auth.openrouter" }))?.value).toBe("old-secret")
    expect(profiles.size).toBe(0)
  })

  it("refuses an explicit credentialRef that is occupied, and replaces it with overwriteExisting", async () => {
    const { deps, store } = setup()
    await store.write({ path: "my.slot" }, { value: "old-secret", kind: "pat" })
    await expect(createAuthProfile({ ...input, credentialRef: "my.slot" }, deps)).rejects.toThrow(/already holds a credential/)
    expect((await store.read({ path: "my.slot" }))?.value).toBe("old-secret")
    await createAuthProfile({ ...input, credentialRef: "my.slot", overwriteExisting: true }, deps)
    expect((await store.read({ path: "my.slot" }))?.value).toBe("new-secret")
  })

  it("still creates in an empty slot, and rotating a stored key through the store still replaces it", async () => {
    const { deps, store } = setup()
    const created = await createAuthProfile(input, deps)
    expect(created.credentialRef).toBe("agentproto.auth.openrouter")
    await store.write({ path: created.credentialRef! }, { value: "rotated", kind: "pat" })
    expect((await store.read({ path: created.credentialRef! }))?.value).toBe("rotated")
  })

  it("asks the slot this home owns, not the shared one it can read", async () => {
    const memory = new MemoryStore()
    await memory.write({ path: "agentproto.auth.openrouter" }, { value: "main-secret", kind: "pat" })
    // Reads see the shared slot (`has`), but a write would go to a slot of its own.
    const store: CredentialStore = {
      read: ref => memory.read(ref),
      has: ref => memory.has(ref),
      holdsOwn: async (_ref: StoreRef) => false,
      write: async () => {},
    }
    const { deps } = setup(store)
    await expect(createAuthProfile(input, deps)).resolves.toMatchObject({ credentialRef: "agentproto.auth.openrouter" })
  })
})
