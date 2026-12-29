import { afterEach, describe, expect, it } from "vitest"
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAccountStateStore } from "../account-state-store.js"

const dirs: string[] = []
const dir = () => {
  const d = mkdtempSync(join(tmpdir(), "account-states-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("account state store", () => {
  it("round-trips the statuses and login problems it was given", async () => {
    const path = join(dir(), "states.json")
    const store = createAccountStateStore(path)
    const states = { a: { status: "ok" }, b: { status: "login_required", loginProblem: "missing" } }
    await store.save(states)
    expect(await store.load()).toEqual(states)
  })

  it("writes a 0600 file, through a rename that leaves no temporary file", async () => {
    const d = dir()
    const path = join(d, "nested", "states.json")
    await createAccountStateStore(path).save({ a: { status: "ok" } })
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readdirSync(join(d, "nested"))).toEqual(["states.json"])
    await createAccountStateStore(path).save({ a: { status: "exhausted" } })
    expect(readdirSync(join(d, "nested"))).toEqual(["states.json"])
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ version: 1, states: { a: { status: "exhausted" } } })
  })

  it("reads nothing from a missing file, bad JSON, another version, or states that are not an object", async () => {
    const d = dir()
    const path = join(d, "states.json")
    const store = createAccountStateStore(path)
    expect(await store.load()).toBeUndefined()
    for (const text of [
      "{not json",
      "null",
      JSON.stringify({ version: 2, states: { a: { status: "ok" } } }),
      JSON.stringify({ states: { a: { status: "ok" } } }),
      JSON.stringify({ version: 1, states: [] }),
      JSON.stringify({ version: 1, states: "x" }),
      JSON.stringify({ version: 1 }),
    ]) {
      writeFileSync(path, text)
      expect(await store.load()).toBeUndefined()
    }
  })

  it("skips invalid entries and keeps the valid ones", async () => {
    const path = join(dir(), "states.json")
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        states: {
          good: { status: "ok", extra: 1 },
          problem: { status: "login_required", loginProblem: "rejected" },
          badStatus: { status: 3 },
          nothing: null,
          text: "ok",
          badProblem: { status: "ok", loginProblem: 7 },
        },
      }),
    )
    expect(await createAccountStateStore(path).load()).toEqual({
      good: { status: "ok" },
      problem: { status: "login_required", loginProblem: "rejected" },
      badProblem: { status: "ok" },
    })
  })
})
