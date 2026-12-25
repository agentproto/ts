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
import { hermesConfigRef, readYamlKeyValue } from "../store/linked-ref.js"

const REF = hermesConfigRef("OPENROUTER_API_KEY")

describe("linked credential refs", () => {
  let home: string
  let store: KeychainStore
  const config = (text: string) => writeFile(join(home, ".hermes", "config.yaml"), text)

  beforeEach(async () => {
    vi.clearAllMocks()
    home = await mkdtemp(join(tmpdir(), "linked-ref-"))
    await mkdir(join(home, ".hermes"))
    store = new KeychainStore({ homeDir: home })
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
