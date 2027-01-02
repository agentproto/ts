import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  addAuthProfile,
  authProfilesPath,
  getAuthProfile,
  listAuthProfiles,
  loadAuthProfiles,
  removeAuthProfile,
  unreadableSlotUsers,
} from "../profile-store.js"
import { registerSubaccountProvider, unregisterSubaccountProvider } from "../subaccounts.js"

// authProfilesPath() resolves under os.homedir() → $HOME on POSIX, so a temp
// HOME fully isolates these tests (same isolation providers-store's own
// tests use, providers-store/src/__tests__/providers-store.test.ts:17-20).
let prevHome: string | undefined
let home: string

beforeEach(async () => {
  prevHome = process.env.HOME
  home = await mkdtemp(join(tmpdir(), "agp-auth-profiles-"))
  process.env.HOME = home
})

afterEach(async () => {
  if (prevHome === undefined) delete process.env.HOME
  else process.env.HOME = prevHome
  await rm(home, { recursive: true, force: true })
})

describe("auth profile store", () => {
  it("starts empty when no file exists", async () => {
    await expect(listAuthProfiles()).resolves.toEqual([])
    await expect(getAuthProfile("missing")).resolves.toBeUndefined()
  })

  it("add → get round-trips a profile", async () => {
    await addAuthProfile({
      id: "jeremy-max",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "keychain:anthropic:jeremy-max",
      label: "Jeremy Max",
    })
    await expect(getAuthProfile("jeremy-max")).resolves.toEqual({
      id: "jeremy-max",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "keychain:anthropic:jeremy-max",
      label: "Jeremy Max",
    })
    // The public TypeScript shape is endpoint-based, but v1 disk data keeps
    // `vendor` so hand-written config and older external scripts remain valid.
    const disk = JSON.parse(await readFile(authProfilesPath(), "utf8"))
    expect(disk.profiles["jeremy-max"]).toMatchObject({ vendor: "anthropic" })
    expect(disk.profiles["jeremy-max"]).not.toHaveProperty("endpoint")
  })

  it("supports N named profiles per endpoint", async () => {
    await addAuthProfile({
      id: "jeremy-max",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "ref-1",
    })
    await addAuthProfile({
      id: "work-anthropic-key",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref-2",
    })
    await addAuthProfile({
      id: "personal-moonshot",
      endpoint: "moonshot",
      method: "api-key",
      credentialRef: "ref-3",
    })

    const anthropicProfiles = await listAuthProfiles("anthropic")
    expect(anthropicProfiles.map(p => p.id).sort()).toEqual([
      "jeremy-max",
      "work-anthropic-key",
    ])
    await expect(listAuthProfiles()).resolves.toHaveLength(3)
  })

  it("add replaces an existing profile with the same id", async () => {
    await addAuthProfile({
      id: "p1",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref-old",
    })
    await addAuthProfile({
      id: "p1",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "ref-new",
    })
    await expect(getAuthProfile("p1")).resolves.toEqual({
      id: "p1",
      endpoint: "anthropic",
      method: "oauth-bearer",
      credentialRef: "ref-new",
    })
    await expect(listAuthProfiles()).resolves.toHaveLength(1)
  })

  it("remove deletes a profile and reports prior existence", async () => {
    await addAuthProfile({
      id: "p1",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
    })
    await expect(removeAuthProfile("p1")).resolves.toBe(true)
    await expect(removeAuthProfile("p1")).resolves.toBe(false)
    await expect(getAuthProfile("p1")).resolves.toBeUndefined()
  })

  it("writes auth-profiles.json with mode 0600", async () => {
    await addAuthProfile({
      id: "p1",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
    })
    const { mode } = await stat(authProfilesPath())
    expect(mode & 0o777).toBe(0o600)
  })

  it("round-trips the additive `disabled` + `models` fields (WS2/WS3)", async () => {
    await addAuthProfile({
      id: "curated",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
      disabled: true,
      models: { mode: "allow", ids: ["anthropic/claude-opus-4-8"] },
    })
    await expect(getAuthProfile("curated")).resolves.toEqual({
      id: "curated",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
      disabled: true,
      models: { mode: "allow", ids: ["anthropic/claude-opus-4-8"] },
    })
    // On disk the fields sit alongside the `vendor` alias, unencrypted metadata.
    const disk = JSON.parse(await readFile(authProfilesPath(), "utf8"))
    expect(disk.profiles["curated"]).toMatchObject({
      vendor: "anthropic",
      disabled: true,
      models: { mode: "allow", ids: ["anthropic/claude-opus-4-8"] },
    })
  })

  it("round-trips the additive `routes` cross-route field", async () => {
    await addAuthProfile({
      id: "ws03",
      endpoint: "opencode",
      method: "api-key",
      credentialRef: "ref-ws03",
      routes: ["opencode-go"],
    })
    await expect(getAuthProfile("ws03")).resolves.toEqual({
      id: "ws03",
      endpoint: "opencode",
      method: "api-key",
      credentialRef: "ref-ws03",
      routes: ["opencode-go"],
    })
    const disk = JSON.parse(await readFile(authProfilesPath(), "utf8"))
    expect(disk.profiles["ws03"]).toMatchObject({
      vendor: "opencode",
      routes: ["opencode-go"],
    })
  })

  it("round-trips the additive `origin` provenance field (WS6)", async () => {
    await addAuthProfile({
      id: "imported",
      endpoint: "openrouter",
      method: "api-key",
      credentialRef: "ref",
      origin: "env",
      replacedCopyRef: "agentproto.auth.old",
    })
    await expect(getAuthProfile("imported")).resolves.toMatchObject({ origin: "env" })
    const disk = JSON.parse(await readFile(authProfilesPath(), "utf8"))
    expect(disk.profiles["imported"]).toMatchObject({ vendor: "openrouter", origin: "env" })
  })

  it("a profile written without the additive fields stays byte-identical (back-compat)", async () => {
    await addAuthProfile({
      id: "plain",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
    })
    const disk = JSON.parse(await readFile(authProfilesPath(), "utf8"))
    expect(disk.profiles["plain"]).not.toHaveProperty("disabled")
    expect(disk.profiles["plain"]).not.toHaveProperty("models")
    await expect(getAuthProfile("plain")).resolves.toEqual({
      id: "plain",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "ref",
    })
  })

  it("never inlines a secret — only credentialRef is stored", async () => {
    await addAuthProfile({
      id: "p1",
      endpoint: "anthropic",
      method: "api-key",
      credentialRef: "keychain:anthropic:p1",
    })
    const file = await loadAuthProfiles()
    const raw = JSON.stringify(file)
    expect(raw).toContain("keychain:anthropic:p1")
    expect(raw).not.toMatch(/sk-ant-|sk-or-/)
  })
})

describe("sub-account pins", () => {
  it("round-trips a pin and migrates a legacy provider-encoded source on read", async () => {
    registerSubaccountProvider({
      id: "fake",
      source: "fake-login",
      kinds: ["project"],
      list: async () => ({ account: { id: "a" }, subaccounts: [] }),
      resolve: async () => ({}),
      migrateLegacySource: src => (src.startsWith("fake-login:") ? { kind: "project", id: src.slice(11) } : undefined),
    })
    try {
      await addAuthProfile({
        id: "pinned",
        endpoint: "fake-api",
        method: "api-key",
        source: "fake-login",
        subaccount: { kind: "project", id: "p1", name: "One" },
      })
      await addAuthProfile({ id: "old", endpoint: "fake-api", method: "api-key", source: "fake-login:p2" })
      await expect(getAuthProfile("pinned")).resolves.toMatchObject({ subaccount: { kind: "project", id: "p1", name: "One" } })
      await expect(getAuthProfile("old")).resolves.toMatchObject({
        source: "fake-login",
        subaccount: { kind: "project", id: "p2" },
      })
      const listed = await listAuthProfiles()
      expect(listed.find(p => p.id === "old")?.subaccount).toEqual({ kind: "project", id: "p2" })
      // Migration is on read only — the file keeps the legacy string.
      const raw = await readFile(authProfilesPath(), "utf8")
      expect(raw).toContain("fake-login:p2")
    } finally {
      unregisterSubaccountProvider("fake")
    }
  })
})

describe("codexHome on disk", () => {
  it("round-trips codexHome and a workspace pin", async () => {
    await addAuthProfile({
      id: "codex-solo",
      endpoint: "openai",
      method: "oauth-bearer",
      source: "codex",
      codexHome: "~/.codex-solo",
      subaccount: { kind: "workspace", id: "acct-solo", name: "Solo Space" },
    })
    const got = await getAuthProfile("codex-solo")
    expect(got?.codexHome).toBe("~/.codex-solo")
    expect(got?.subaccount?.kind).toBe("workspace")
  })
})

describe("auth profile store with content it cannot read", () => {
  const SECRET = "sk-do-not-print-me"
  const good = { id: "good", vendor: "anthropic", method: "api-key", credentialRef: "slot-good", addedLater: 1 }
  const broken = { id: "broken", vendor: "anthropic", method: SECRET, credentialRef: "slot-shared" }
  let prevAgentprotoHome: string | undefined
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    prevAgentprotoHome = process.env.AGENTPROTO_HOME
    delete process.env.AGENTPROTO_HOME
    await mkdir(dirname(authProfilesPath()), { recursive: true })
    warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  })

  afterEach(() => {
    if (prevAgentprotoHome !== undefined) process.env.AGENTPROTO_HOME = prevAgentprotoHome
    warn.mockRestore()
  })

  const seed = (body: unknown) =>
    writeFile(authProfilesPath(), typeof body === "string" ? body : JSON.stringify(body), { mode: 0o600 })
  const onDisk = async () => JSON.parse(await readFile(authProfilesPath(), "utf8"))
  const next = { id: "new", endpoint: "moonshot", method: "api-key" as const, credentialRef: "slot-new" }

  it("skips only the invalid entry and warns with its name, not its content", async () => {
    await seed({ version: 1, profiles: { good, broken } })
    expect((await listAuthProfiles()).map(p => p.id)).toEqual(["good"])
    const said = warn.mock.calls.flat().join("\n")
    expect(said).toContain('"broken"')
    expect(said).toContain("method")
    expect(said).not.toContain(SECRET)
    expect(said).not.toContain("slot-shared")
  })

  it("keeps the invalid entry and untouched fields as they were across writes", async () => {
    await seed({ version: 1, note: "kept", profiles: { good, broken } })
    await addAuthProfile(next)
    await removeAuthProfile("new")
    await addAuthProfile(next)
    const disk = await onDisk()
    expect(disk.note).toBe("kept")
    expect(disk.profiles.broken).toEqual(broken)
    expect(disk.profiles.good).toEqual(good)
    expect(disk.profiles.new).toMatchObject({ vendor: "moonshot" })
  })

  it("does not overwrite an invalid entry with a profile of the same id, but removes it by id", async () => {
    await seed({ version: 1, profiles: { broken } })
    await expect(addAuthProfile({ ...next, id: "broken" })).rejects.toThrow('"broken"')
    expect((await onDisk()).profiles.broken).toEqual(broken)
    await expect(removeAuthProfile("broken")).resolves.toBe(true)
    expect((await onDisk()).profiles).toEqual({})
  })

  it("reports the credential slots invalid entries still point at", async () => {
    await seed({ version: 1, profiles: { good, broken } })
    await expect(unreadableSlotUsers()).resolves.toEqual([{ id: "broken", credentialRef: "slot-shared" }])
  })

  it.each([
    ["not JSON", `{"version":1,"profiles":{"a":"${SECRET}"`],
    ["a newer version", JSON.stringify({ version: 2, profiles: { good } })],
    ["no profile map", JSON.stringify({ version: 1, profiles: [good] })],
  ])("never rewrites a file that is %s, and copies it aside", async (_label, body) => {
    await seed(body)
    await expect(listAuthProfiles()).resolves.toEqual([])
    const refusal = await addAuthProfile(next).then(() => "", (err: Error) => err.message)
    expect(refusal).toContain("left untouched")
    expect(refusal).not.toContain(SECRET)
    await expect(removeAuthProfile("good")).rejects.toThrow("left untouched")
    expect(await readFile(authProfilesPath(), "utf8")).toBe(body)
    const copies = (await readdir(dirname(authProfilesPath()))).filter(n => n.includes(".unreadable-"))
    expect(copies).toHaveLength(1)
    const copy = join(dirname(authProfilesPath()), copies[0]!)
    expect(await readFile(copy, "utf8")).toBe(body)
    expect((await stat(copy)).mode & 0o777).toBe(0o600)
    expect(warn.mock.calls.flat().join("\n")).not.toContain(SECRET)
  })

  it("replaces the file by rename, keeping mode 0600", async () => {
    await addAuthProfile(next)
    const before = await stat(authProfilesPath())
    await addAuthProfile({ ...next, id: "other" })
    const after = await stat(authProfilesPath())
    expect(after.ino).not.toBe(before.ino)
    expect(after.mode & 0o777).toBe(0o600)
    expect((await readdir(dirname(authProfilesPath()))).filter(n => n.endsWith(".tmp"))).toEqual([])
  })
})
