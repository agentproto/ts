/**
 * `agentproto app secret`: the value lands in the slot the daemon reads, only
 * for a declared name, never over an existing one by accident, and is never
 * printed. In-memory store: no real key store is touched.
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MemoryStore } from "@agentproto/auth"
import { createStoreAppSecretSource } from "@agentproto/runtime/app-secrets"
import { runAppSecret, type AppSecretDeps } from "../commands/app-secret.js"

const APP = "@acme/example-app"
const VALUE = "made-up-value-123"
let dir: string
let store: MemoryStore

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "app-secret-"))
  await mkdir(join(dir, ".agentproto"))
  await writeFile(join(dir, ".agentproto", "APP.md"), `---\nid: "${APP}"\nrequires:\n  secrets: [API_KEY, KEY_FILE]\n---\n`)
  store = new MemoryStore()
})
afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

async function run(args: string[], over: Partial<AppSecretDeps> = {}) {
  let out = ""
  vi.spyOn(process.stdout, "write").mockImplementation((c: unknown) => ((out += String(c)), true))
  vi.spyOn(process.stderr, "write").mockImplementation((c: unknown) => ((out += String(c)), true))
  const code = await runAppSecret(args, {
    store,
    appDir: id => (id === APP ? dir : undefined),
    isTTY: true,
    prompt: async () => VALUE,
    readPipe: async () => Buffer.from(`${VALUE}\n`),
    ...over,
  })
  vi.restoreAllMocks()
  expect(out).not.toContain(VALUE)
  return { code, out }
}
/** What the daemon gets for the name. */
const daemonReads = (name: string) => createStoreAppSecretSource({ store }).read(APP, name)

describe("agentproto app secret", () => {
  it("stores a prompted or piped value where the daemon reads it", async () => {
    expect((await run(["set", APP, "API_KEY"])).code).toBe(0)
    expect(await daemonReads("API_KEY")).toBe(VALUE)
    expect((await run(["set", APP, "KEY_FILE"], { isTTY: false })).code).toBe(0)
    expect(await daemonReads("KEY_FILE")).toBe(VALUE)
  })

  it("keeps a file of several lines as it is, and drops the line break after a single line", async () => {
    const file = join(dir, "key.json")
    const text = `{\r\n  "note": "é",\n${`  "${"Ab+/".repeat(16)}"\n`.repeat(30)}}\n`
    await writeFile(file, text)
    expect((await run(["set", APP, "KEY_FILE", "--from-file", file])).code).toBe(0)
    expect(await daemonReads("KEY_FILE")).toBe(text)
    await writeFile(file, `${VALUE}\n`)
    expect((await run(["set", APP, "API_KEY", "--from-file", file])).code).toBe(0)
    expect(await daemonReads("API_KEY")).toBe(VALUE)
  })

  it("never replaces a stored value without --replace, and says so before asking for one", async () => {
    await run(["set", APP, "API_KEY"])
    const prompt = vi.fn(async () => "other")
    const kept = await run(["set", APP, "API_KEY"], { prompt })
    expect(kept.code).toBe(1)
    expect(kept.out).toContain("--replace")
    expect(prompt).not.toHaveBeenCalled()
    expect(await daemonReads("API_KEY")).toBe(VALUE)
    expect((await run(["set", APP, "API_KEY", "--replace"], { prompt })).code).toBe(0)
    expect(await daemonReads("API_KEY")).toBe("other")
  })

  it("does not write when the key store cannot say whether a value is there", async () => {
    const write = vi.spyOn(store, "write")
    vi.spyOn(store, "has").mockRejectedValue(new Error("key store is locked"))
    const code = await runAppSecret(["set", APP, "API_KEY"], { store, appDir: () => dir, isTTY: true, prompt: async () => VALUE, readPipe: async () => Buffer.alloc(0) })
    expect(code).toBe(1)
    expect(write).not.toHaveBeenCalled()
  })

  it("accepts only a declared name of an installed app", async () => {
    for (const verb of ["set", "rm"]) {
      const refused = await run([verb, APP, "OTHER"])
      expect(refused.code).toBe(1)
      expect(refused.out).toContain("API_KEY, KEY_FILE")
    }
    expect((await run(["set", "@acme/absent", "API_KEY"])).code).toBe(1)
    expect((await run(["list", "@acme/absent"])).code).toBe(1)
  })

  it("never repeats a value passed on the command line by mistake", async () => {
    // `run` checks that the output does not hold it.
    expect((await run(["set", APP, "API_KEY", VALUE])).code).toBe(2)
    expect((await run(["set", APP, "API_KEY", `--value=${VALUE}`])).code).toBe(2)
    expect((await run(["set", APP, VALUE])).code).toBe(1)
    expect((await run(["set", VALUE, "API_KEY"])).code).toBe(1)
    expect((await run(["set", APP, "API_KEY", "--from-file", VALUE])).code).toBe(1)
    expect(await daemonReads("API_KEY")).toBeUndefined()
  })

  it("refuses an empty value, several lines in the prompt, and a file that is not text", async () => {
    const file = join(dir, "key.bin")
    await writeFile(file, Buffer.from([0xff, 0xfe, 0x00]))
    expect((await run(["set", APP, "API_KEY"], { prompt: async () => " " })).code).toBe(1)
    expect((await run(["set", APP, "API_KEY"], { prompt: async () => "a\nb" })).out).toContain("--from-file")
    expect((await run(["set", APP, "API_KEY", "--from-file", file])).code).toBe(1)
    expect(await daemonReads("API_KEY")).toBeUndefined()
  })

  it("lists names and their state, and removes", async () => {
    await run(["set", APP, "API_KEY"])
    expect((await run(["list", APP])).out).toBe("API_KEY  stored\nKEY_FILE  not stored\n")
    expect(JSON.parse((await run(["list", APP, "--json"])).out)).toEqual({
      appId: APP,
      secrets: [{ name: "API_KEY", stored: true }, { name: "KEY_FILE", stored: false }],
    })
    expect((await run(["rm", APP, "API_KEY"])).out).toContain("Removed")
    expect(await daemonReads("API_KEY")).toBeUndefined()
    const again = await run(["rm", APP, "API_KEY"])
    expect(again.code).toBe(0)
    expect(again.out).toContain("Nothing to remove")
  })
})
