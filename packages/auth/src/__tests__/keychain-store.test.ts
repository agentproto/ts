import { describe, it, expect, vi, beforeEach } from "vitest"

const { readKeychainTokenMock, writeKeychainTokenMock, deleteKeychainTokenMock } =
  vi.hoisted(() => ({
    readKeychainTokenMock: vi.fn(),
    writeKeychainTokenMock: vi.fn(),
    deleteKeychainTokenMock: vi.fn(),
  }))

vi.mock("../token-store.js", () => ({
  hasKeychainToken: vi.fn(),
  readKeychainToken: readKeychainTokenMock,
  writeKeychainToken: writeKeychainTokenMock,
  deleteKeychainToken: deleteKeychainTokenMock,
}))

import { KeychainStore } from "../store/keychain-store.js"

describe("KeychainStore", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("stores ASCII only, and gives several lines and accents back unchanged", async () => {
    const value = '{\n  "name": "Zoé 🔑"\n}\n'
    const store = new KeychainStore()
    await store.write({ path: "svc", account: "acct" }, { value, kind: "pat" })
    const raw = writeKeychainTokenMock.mock.calls[0]?.[2] as string
    expect(raw).toMatch(/^[\x20-\x7e]+$/)
    readKeychainTokenMock.mockResolvedValue(raw)
    await expect(store.read({ path: "svc", account: "acct" })).resolves.toMatchObject({ value })
  })

  it("unwraps an envelope slot whose kind is a foreign label (e.g. k=api-key)", async () => {
    // Some profile keychain slots are stored as a JSON envelope
    // {"v":"<secret>","k":"api-key"} (not a bare token). read() must return
    // the unwrapped secret, never the raw envelope string.
    readKeychainTokenMock.mockResolvedValue(
      JSON.stringify({ v: "sk-cc-secret", k: "api-key" }),
    )

    const store = new KeychainStore()
    await expect(
      store.read({ path: "agentproto.auth.command-code" }),
    ).resolves.toEqual({ value: "sk-cc-secret", kind: "pat" })

    expect(readKeychainTokenMock).toHaveBeenCalledWith(
      "agentproto.auth.command-code",
      "agentproto.auth.command-code",
    )
  })

  it("unwraps a known-kind envelope", async () => {
    readKeychainTokenMock.mockResolvedValue(
      JSON.stringify({ v: "sk-pat", k: "pat", e: "2099-01-01T00:00:00Z" }),
    )

    const store = new KeychainStore()
    await expect(store.read({ path: "svc" })).resolves.toEqual({
      value: "sk-pat",
      kind: "pat",
      expiresAt: "2099-01-01T00:00:00Z",
    })
  })

  it("falls back to a bare token string as a pat (pre-envelope back-compat)", async () => {
    readKeychainTokenMock.mockResolvedValue("sk-bare-token")

    const store = new KeychainStore()
    await expect(store.read({ path: "svc", account: "acct" })).resolves.toEqual({
      value: "sk-bare-token",
      kind: "pat",
    })
  })

  it("returns undefined when the slot is empty", async () => {
    readKeychainTokenMock.mockResolvedValue(undefined)

    const store = new KeychainStore()
    await expect(store.read({ path: "svc" })).resolves.toBeUndefined()
  })

  it("writes the JSON envelope (round-trippable by read)", async () => {
    writeKeychainTokenMock.mockResolvedValue(undefined)
    readKeychainTokenMock.mockImplementation(async () =>
      JSON.stringify({ v: "sk-rt", k: "pat" }),
    )

    const store = new KeychainStore()
    await store.write(
      { path: "agentproto.auth.command-code" },
      { value: "sk-rt", kind: "pat" },
    )

    expect(writeKeychainTokenMock).toHaveBeenCalledWith(
      "agentproto.auth.command-code",
      "agentproto.auth.command-code",
      JSON.stringify({ v: "sk-rt", k: "pat" }),
    )

    await expect(
      store.read({ path: "agentproto.auth.command-code" }),
    ).resolves.toEqual({ value: "sk-rt", kind: "pat" })
  })
})
