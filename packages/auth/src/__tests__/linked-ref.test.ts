import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const tokenStore = vi.hoisted(() => ({
  readKeychainToken: vi.fn(),
  writeKeychainToken: vi.fn(),
  deleteKeychainToken: vi.fn(),
}))
vi.mock("../token-store.js", () => tokenStore)

import { createAuthProfile, deleteAuthProfile, linkAuthProfile, type ProfileProvisionDeps } from "../profile-provision.js"
import type { AuthProfile } from "../profile-types.js"
import { KeychainStore } from "../store/keychain-store.js"
import { MemoryStore } from "../store/memory-store.js"
import { hermesConfigRef, hermesHomeDir, readYamlKeyValue } from "../store/linked-ref.js"

const REF = hermesConfigRef("OPENROUTER_API_KEY")

describe("linked credential refs", () => {
  let home: string
  let store: KeychainStore
  const config = (text: string) => writeFile(join(home, ".hermes", "config.yaml"), text)

  beforeEach(async () => {
    vi.clearAllMocks()
    home = await mkdtemp(join(tmpdir(), "linked-ref-"))
    await mkdir(join(home, ".hermes"))
    store = new KeychainStore({ hermesHome: join(home, ".hermes") })
  })
  afterEach(async () => {
    await rm(home, { recursive: true, force: true })
    for (const fn of Object.values(tokenStore)) expect(fn).not.toHaveBeenCalled()
  })

  it("reads the current value from the owning file, following a rotation", async () => {
    await config('model: x\nOPENROUTER_API_KEY: "fake-one"\n')
    expect(await store.read({ path: REF })).toEqual({ value: "fake-one", kind: "pat" })
    await config("OPENROUTER_API_KEY: fake-two\n")
    expect((await store.read({ path: REF }))?.value).toBe("fake-two")
  })

  it("looks where Hermes keeps its config: HERMES_HOME, else the platform's default", async () => {
    const at = (platform: NodeJS.Platform, HERMES_HOME?: string, env = {}) =>
      hermesHomeDir({ homeDir: platform === "win32" ? "C:\\h" : "/h", env: { ...env, HERMES_HOME }, platform })
    expect(at("linux")).toBe("/h/.hermes")
    expect(at("win32", " ")).toBe("C:\\h\\AppData\\Local\\hermes")
    expect(at("win32", undefined, { LOCALAPPDATA: "D:\\Local" })).toBe("D:\\Local\\hermes")
    // Same reading of the variable as Hermes: trimmed, variables, then `~`.
    expect(at("linux", " /srv/hermes\n")).toBe("/srv/hermes")
    expect(at("linux", "~/.hermes-work")).toBe("/h/.hermes-work")
    expect(at("linux", "$DATA/${NAME}/$UNSET", { DATA: "/data", NAME: "hermes" })).toBe("/data/hermes/$UNSET")
    expect(at("linux", "~other/x")).toBe("~other/x")
    expect(at("win32", "~\\hermes")).toBe("C:\\h\\hermes")
    expect(at("win32", "%DATA%\\hermes", { DATA: "D:" })).toBe("D:\\hermes")
    vi.stubEnv("HERMES_HOME", join(home, ".hermes"))
    try {
      await config("OPENROUTER_API_KEY: fake-one\n")
      expect((await new KeychainStore().read({ path: REF }))?.value).toBe("fake-one")
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("is absent when the file or the key is gone", async () => {
    expect(await store.read({ path: REF })).toBeUndefined()
    await config("model: x\n")
    expect(await store.read({ path: REF })).toBeUndefined()
  })

  it("only resolves the known keys", async () => {
    await config("OTHER_SECRET: fake-other\n")
    expect(await store.read({ path: "hermes-config:OTHER_SECRET" })).toBeUndefined()
  })

  it("refuses to write", async () => {
    await expect(store.write({ path: REF }, { value: "x", kind: "pat" })).rejects.toThrow(/owned by another tool/)
  })

  it("creates and deletes a linked profile without touching the store or the file", async () => {
    await config("OPENROUTER_API_KEY: fake-one\n")
    const profiles = new Map<string, AuthProfile>()
    const deps: ProfileProvisionDeps = {
      store,
      getProfile: async id => profiles.get(id),
      listProfiles: async () => [...profiles.values()],
      addProfile: async p => void profiles.set(p.id, p),
      removeProfile: async id => profiles.delete(id),
    }
    await createAuthProfile({ id: "h", endpoint: "openrouter", method: "api-key", linkedRef: REF }, deps)
    expect(profiles.get("h")).toEqual({ id: "h", endpoint: "openrouter", method: "api-key", credentialRef: REF })
    await deleteAuthProfile("h", deps)
    expect(profiles.size).toBe(0)
    expect((await store.read({ path: REF }))?.value).toBe("fake-one")
  })

  describe("replacing a copy", () => {
    const COPY = "agentproto.auth.openrouter"
    const setup = async () => {
      const memory = new MemoryStore()
      await memory.write({ path: COPY }, { value: "fake-one", kind: "pat" })
      const start: AuthProfile = { id: "h", endpoint: "openrouter", method: "api-key", credentialRef: COPY, label: "Mine" }
      const profiles = new Map([["h", start]])
      const deps: ProfileProvisionDeps = {
        store: memory,
        getProfile: async id => profiles.get(id),
        listProfiles: async () => [...profiles.values()],
        addProfile: async p => void profiles.set(p.id, p),
        removeProfile: async id => profiles.delete(id),
      }
      return { memory, profiles, deps, start, link: () => linkAuthProfile("h", REF, "fake-one", deps) }
    }

    it("says what changed when the copy cannot be removed, and finishes on the next run", async () => {
      const { memory, profiles, start, link } = await setup()
      const remove = vi.spyOn(memory, "delete").mockRejectedValueOnce(new Error("key store locked"))
      const error = String(await link().catch((e: Error) => e))
      expect(error).toMatch(/now linked.*could not be removed.*key store locked.*again to finish/)
      expect(error).not.toContain("fake-one")
      expect(profiles.get("h")).toEqual({ ...start, credentialRef: REF, replacedCopyRef: COPY })
      expect(await memory.read({ path: COPY })).toBeDefined()

      expect(await link()).toEqual({ ...start, credentialRef: REF })
      expect(profiles.get("h")).toEqual({ ...start, credentialRef: REF })
      expect(await memory.read({ path: COPY })).toBeUndefined()
      await link()
      expect(remove).toHaveBeenCalledTimes(2)
    })

    it("does not believe a removal that left the copy there", async () => {
      const { memory, profiles, link } = await setup()
      vi.spyOn(memory, "delete").mockResolvedValueOnce()
      await expect(link()).rejects.toThrow(/still there/)
      expect(profiles.get("h")?.replacedCopyRef).toBe(COPY)
    })

    it("never removes the copy when the link did not get saved", async () => {
      const { memory, deps, link } = await setup()
      const remove = vi.spyOn(memory, "delete")
      deps.addProfile = async () => {}
      await expect(link()).rejects.toThrow(/was not saved; its copy of the key was kept/)
      deps.addProfile = async () => { throw new Error("disk full") }
      await expect(link()).rejects.toThrow(/disk full/)
      expect(remove).not.toHaveBeenCalled()
    })

    it("a slot another profile took meanwhile is left alone", async () => {
      const { memory, profiles, start, link } = await setup()
      vi.spyOn(memory, "delete").mockRejectedValueOnce(new Error("locked"))
      await expect(link()).rejects.toThrow(/locked/)
      profiles.set("n", { ...start, id: "n" })
      expect(await link()).not.toHaveProperty("replacedCopyRef")
      expect(await memory.read({ path: COPY })).toBeDefined()
    })

    it("deleting the profile also removes a copy left behind, and can be retried", async () => {
      const { memory, profiles, deps, link } = await setup()
      vi.spyOn(memory, "delete").mockRejectedValueOnce(new Error("locked")).mockRejectedValueOnce(new Error("locked"))
      await expect(link()).rejects.toThrow(/locked/)
      await expect(deleteAuthProfile("h", deps)).rejects.toThrow(/locked/)
      expect(profiles.has("h")).toBe(true)
      await deleteAuthProfile("h", deps)
      expect(profiles.size).toBe(0)
      expect(await memory.read({ path: COPY })).toBeUndefined()
    })
  })

  it("rejects a link combined with a credential, and a ref that is not a link", async () => {
    const deps = { getProfile: async () => undefined } as unknown as ProfileProvisionDeps
    const base = { id: "h", endpoint: "openrouter", method: "api-key" as const }
    await expect(createAuthProfile({ ...base, linkedRef: REF, credential: "x" }, deps)).rejects.toThrow(/linkedRef/)
    await expect(createAuthProfile({ ...base, linkedRef: "some.slot" }, deps)).rejects.toThrow(/linkedRef/)
  })

  it("rejects a link to an unknown key, or to another vendor's key, on create and on link", async () => {
    const profile: AuthProfile = { id: "h", endpoint: "openrouter", method: "api-key", credentialRef: "h.copy" }
    const deps = { getProfile: async () => profile } as unknown as ProfileProvisionDeps
    for (const linkedRef of [hermesConfigRef("SOMETHING_ELSE"), hermesConfigRef("OPENAI_API_KEY")]) {
      await expect(
        createAuthProfile({ id: "n", endpoint: "openrouter", method: "api-key", linkedRef }, deps),
      ).rejects.toThrow(/not a known link/)
      await expect(linkAuthProfile("h", linkedRef, "dummy-value", deps)).rejects.toThrow(/not a known link/)
    }
  })

  it("leaves out a trailing comment, and keeps a # that belongs to the value", () => {
    const read = (text: string) => readYamlKeyValue(`OPENAI_API_KEY: ${text}\n`, "OPENAI_API_KEY")
    expect(read('"dummy-value" # work key')).toBe("dummy-value")
    expect(read("'dummy-value'   # work key")).toBe("dummy-value")
    expect(read("dummy-value # work key")).toBe("dummy-value")
    expect(read("dummy#value")).toBe("dummy#value")
    expect(read('"dummy #value"')).toBe("dummy #value")
    expect(read("# no value yet")).toBeUndefined()
  })

  it("gives unsupported forms back as written: escapes and block values", () => {
    const read = (text: string) => readYamlKeyValue(`OPENAI_API_KEY: ${text}\n`, "OPENAI_API_KEY")
    expect(read('"a\\"b"')).toBe('"a\\"b"')
    expect(read("'it''s'")).toBe("'it''s'")
    expect(read("|\n  dummy-value")).toBe("|")
  })

  it("a blank key does not take the next line as its value", () => {
    expect(readYamlKeyValue("OPENAI_API_KEY:\nmodel: x\n", "OPENAI_API_KEY")).toBeUndefined()
  })
})
