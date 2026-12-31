import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test, vi } from "vitest"
import { createGithubGrantStore } from "./grant-store.js"

test("migrates old vault references and isolates corrupt records during a sweep", async () => {
  const directory = await mkdtemp(join(tmpdir(), "grant-store-"))
  try {
    const invalid = vi.fn()
    const store = createGithubGrantStore(directory, invalid)
    const file = (id: string) => join(directory, `grant-${createHash("sha256").update(id).digest("hex")}.json`)
    const grant = {
      id: "grant", sandboxId: "valid", profileRef: "app", repository: { id: 1, name: "example/project" },
      approver: "operator", phase: "active", installed: true, expiresAt: 100, tokenRefs: ["old-ref"],
    }
    await writeFile(file("valid"), JSON.stringify(grant))
    await writeFile(file("bad"), JSON.stringify({ ...grant, sandboxId: "bad", tokenRefs: [{}] }))
    await writeFile(file("malformed"), "{")
    expect(await store.list()).toEqual([{
      ...grant, tokenRefs: [{ ref: "old-ref", expiresAt: 100 + 65 * 60_000 }],
    }])
    await expect(store.read("bad")).rejects.toThrow()
    expect(await store.list()).toHaveLength(1)
    expect(invalid).toHaveBeenCalledTimes(2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
