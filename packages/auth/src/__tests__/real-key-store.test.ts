/**
 * The key store of the machine itself, on a throwaway CI runner
 * (`.github/workflows/key-store.yml`). Never runs anywhere else: on a person's
 * computer it would write to their own keychain.
 */

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { KeychainStore } from "../store/keychain-store.js"

const enabled = process.env.GITHUB_ACTIONS === "true" && process.env.AGENTPROTO_TEST_REAL_KEY_STORE === "1"

describe.runIf(enabled)("the real key store", () => {
  it("stores, replaces, returns and removes a value of several lines", { timeout: 120_000 }, async () => {
    process.env.AGENTPROTO_HOME = mkdtempSync(join(tmpdir(), "agentproto-key-store-"))
    const store = new KeychainStore()
    const ref = { path: "agentproto.app-secret", account: "@acme/example-app/KEY_FILE" }
    const value = `{\n  "note": "a \\"quoted\\" back\\\\slash, é, $HOME",\n${`  "${"Ab+/".repeat(16)}",\n`.repeat(30)}}\n`
    expect(value.length).toBeGreaterThan(2000)

    expect(await store.has(ref)).toBe(false)
    await store.write(ref, { value: "first", kind: "pat" })
    expect((await store.read(ref))?.value).toBe("first")
    await store.write(ref, { value, kind: "pat" })
    expect(await store.has(ref)).toBe(true)
    expect((await store.read(ref))?.value).toBe(value)
    await store.delete(ref)
    expect(await store.has(ref)).toBe(false)
    expect(await store.read(ref)).toBeUndefined()
  })
})
