import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { IncomingMessage } from "node:http"

// A hook before the file write: a call noted while a batch is being written.
const hooks = vi.hoisted(() => ({ onWrite: undefined as undefined | (() => void) }))
vi.mock("node:fs/promises", async importActual => {
  const actual = await importActual<typeof import("node:fs/promises")>()
  return { ...actual, writeFile: (...a: Parameters<typeof actual.writeFile>) => { hooks.onWrite?.(); return actual.writeFile(...a) } }
})

import { createPageCallCounter, type PageCallCounter } from "../cross-app-count.js"

const KNOWN = new Set(["@acme/front", "@acme/ledger", "@agentproto/store"])
const HOST = "127.0.0.1:18790"
const enc = encodeURIComponent
let dir: string
let file: string
let clock: number

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "page-calls-")); file = join(dir, "state", "app-page-calls.json"); clock = Date.UTC(2026, 11, 24) })
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const counter = (over: Record<string, unknown> = {}): PageCallCounter =>
  createPageCallCounter({ file, isKnownApp: id => KNOWN.has(id), now: () => clock, manual: true, ...over })

const req = (over: { method?: string; url?: string; referer?: string | null; origin?: string | null; host?: string }): IncomingMessage =>
  ({ method: over.method ?? "POST", url: over.url ?? "/", headers: { host: over.host ?? HOST, ...(over.referer ? { referer: over.referer } : {}), ...(over.origin ? { origin: over.origin } : {}) } }) as never
const page = (app: string, tail = "/ui/") => `http://${HOST}/apps/${enc(app)}${tail}`
const door = (app: string) => `/apps/${enc(app)}/tool-call`

describe("the four cases", () => {
  it("same app, another app, unknown caller, outside a browser, each counted apart", async () => {
    const c = counter()
    c.note(req({ referer: page("@acme/front"), origin: `http://${HOST}` }), door("@acme/front"))
    c.note(req({ referer: page("@acme/front"), origin: `http://${HOST}` }), door("@acme/front"))
    c.note(req({ referer: page("@acme/front"), origin: `http://${HOST}` }), door("@acme/ledger"))
    c.note(req({ origin: `http://${HOST}` }), door("@acme/ledger"))
    c.note(req({ referer: "not a url", origin: `http://${HOST}` }), door("@acme/ledger"))
    c.note(req({}), door("@acme/ledger"))
    const r = await c.read()
    expect(r.totals).toEqual({ same: 2, other: 1, unknown: 2, "non-browser": 1 })
    expect(r.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "same", from: "@acme/front", to: "@acme/front", count: 2 }),
      expect.objectContaining({ kind: "other", from: "@acme/front", to: "@acme/ledger", count: 1 }),
      expect.objectContaining({ kind: "unknown", to: "@acme/ledger", count: 2 }),
      expect.objectContaining({ kind: "non-browser", to: "@acme/ledger", count: 1 }),
    ]))
    expect(r.rows.find(x => x.kind === "unknown")).not.toHaveProperty("from")
  })
  it("a page that names the called app in its own route's query (`crossApp`) calls that app", async () => {
    const c = counter()
    c.note(req({ url: `${door("@acme/front")}?crossApp=${enc("@acme/ledger")}`, referer: page("@acme/front") }), door("@acme/front"))
    expect((await c.read()).rows).toEqual([expect.objectContaining({ kind: "other", from: "@acme/front", to: "@acme/ledger" })])
  })
  it("the three doors, and only them, with their own methods", async () => {
    const c = counter()
    const ref = page("@acme/front")
    c.note(req({ referer: ref }), door("@acme/ledger"))
    c.note(req({ referer: ref }), `/apps/${enc("@acme/ledger")}/link-auth`)
    c.note(req({ method: "GET", referer: ref }), `/apps/${enc("@acme/ledger")}/external-blob`)
    c.note(req({ method: "GET", referer: ref }), door("@acme/ledger"))
    c.note(req({ method: "GET", referer: ref }), `/apps/${enc("@acme/ledger")}/ui`)
    c.note(req({ method: "GET", referer: ref }), `/apps/${enc("@acme/ledger")}/ui/assets/app.js`)
    c.note(req({ method: "GET", referer: ref }), `/apps/${enc("@acme/ledger")}/manifest.webmanifest`)
    c.note(req({ referer: ref }), "/sessions")
    expect((await c.read()).totals.other).toBe(3)
  })
  it("the app is read from the encoded or the literal spelling of a scoped id", async () => {
    const c = counter()
    c.note(req({ referer: `http://${HOST}/apps/@acme/front/ui/` }), "/apps/@acme/ledger/tool-call")
    expect((await c.read()).rows).toEqual([expect.objectContaining({ kind: "other", from: "@acme/front", to: "@acme/ledger" })])
  })
})

describe("what is not an app is never written", () => {
  it("an id in the Referer that is no known app is `unknown` and is not kept; neither is a Referer of another host", async () => {
    const c = counter()
    c.note(req({ referer: page("@evil/page") }), door("@acme/ledger"))
    c.note(req({ referer: `http://evil.test:80/apps/${enc("@acme/front")}/ui/`, origin: "http://evil.test" }), door("@acme/ledger"))
    await c.flush()
    const text = readFileSync(file, "utf8")
    expect(text).not.toContain("@evil")
    expect(text).not.toContain("evil.test")
    expect((await c.read()).totals.unknown).toBe(2)
  })
  it("a target that is no known app is only counted in `dropped`, with no id", async () => {
    const c = counter()
    c.note(req({ referer: page("@acme/front") }), door("@ghost/app"))
    await c.flush()
    expect(readFileSync(file, "utf8")).not.toContain("ghost")
    expect((await c.read()).dropped).toBe(1)
  })
  it("no tool, argument, address, query, token or session is read into the file", async () => {
    const c = counter()
    const secret = "tok_SECRET_VALUE"
    c.note(req({ url: `${door("@acme/ledger")}?crossApp=${enc("@acme/ledger")}&token=${secret}&sessionId=sess_1`, referer: `${page("@acme/front")}?sessionId=sess_9#link=${secret}` }), door("@acme/ledger"))
    await c.flush()
    const text = readFileSync(file, "utf8")
    for (const bad of [secret, "sess_", "sessionId", "link=", "?", "tool-call"]) expect(text).not.toContain(bad)
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(["dropped", "rows", "since", "totals", "version"])
  })
})

describe("the rows are bounded", () => {
  it("beyond the limit new pairs are counted in `dropped`, known pairs keep counting", async () => {
    const apps = ["a", "b", "c", "d"].map(n => `@acme/${n}`)
    const c = createPageCallCounter({ file, isKnownApp: id => apps.includes(id) || KNOWN.has(id), now: () => clock, manual: true, maxRows: 3 })
    for (const from of apps) c.note(req({ referer: page(from) }), door("@acme/a"))
    c.note(req({ referer: page("@acme/a") }), door("@acme/a"))
    const r = await c.read()
    expect(r.rows).toHaveLength(3)
    expect(r.dropped).toBe(1)
    expect(r.rows.find(x => x.from === "@acme/a")?.count).toBe(2)
  })
})

describe("the file", () => {
  it("is written in a batch, 0600, and survives a restart: a new counter adds to what is on disk", async () => {
    const a = counter()
    a.note(req({ referer: page("@acme/front") }), door("@acme/front"))
    expect(() => statSync(file)).toThrow()
    clock += 1000
    await a.flush()
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const b = counter()
    clock += 5000
    b.note(req({ referer: page("@acme/front") }), door("@acme/front"))
    const r = await b.read()
    expect(r.rows).toEqual([expect.objectContaining({ kind: "same", count: 2, first: "2026-12-24T00:00:00.000Z", last: "2026-12-24T00:00:06.000Z" })])
    await b.flush()
    expect(JSON.parse(readFileSync(file, "utf8")).totals.same).toBe(2)
  })
  it("counts first and last dates, and an empty counter reads as zeros, not as a missing file", async () => {
    const r = await counter().read()
    expect(r).toMatchObject({ rows: [], dropped: 0, totals: { same: 0, other: 0, unknown: 0, "non-browser": 0 } })
  })
  it("a write that fails changes nothing: the call goes on, the counts wait for the next write", async () => {
    mkdirSync(`${file}.tmp.${process.pid}`, { recursive: true }) // the temporary file's place is a folder: the write fails
    const c = counter()
    expect(() => c.note(req({ referer: page("@acme/front") }), door("@acme/front"))).not.toThrow()
    await expect(c.flush()).resolves.toBeUndefined()
    expect((await c.read()).totals.same).toBe(1)
    rmSync(`${file}.tmp.${process.pid}`, { recursive: true, force: true })
    await c.flush()
    expect(JSON.parse(readFileSync(file, "utf8")).totals.same).toBe(1)
  })
  it("a call noted while a batch is being written is neither lost nor counted twice", async () => {
    const c = counter()
    c.note(req({ referer: page("@acme/front") }), door("@acme/front"))
    hooks.onWrite = () => { hooks.onWrite = undefined; c.note(req({ referer: page("@acme/front") }), door("@acme/front")) }
    await c.flush()
    expect(JSON.parse(readFileSync(file, "utf8")).totals.same).toBe(1) // the batch taken
    expect((await c.read()).totals.same).toBe(2) // disk plus the one that arrived meanwhile
    await c.flush()
    expect(JSON.parse(readFileSync(file, "utf8")).totals.same).toBe(2)
    expect((await c.read()).totals.same).toBe(2)
  })
  it("a failed write puts the batch back with what came in meanwhile", async () => {
    mkdirSync(`${file}.tmp.${process.pid}`, { recursive: true })
    const c = counter()
    c.note(req({ referer: page("@acme/front") }), door("@acme/front"))
    hooks.onWrite = () => { hooks.onWrite = undefined; c.note(req({ referer: page("@acme/front") }), door("@acme/front")) }
    await c.flush()
    expect((await c.read()).totals.same).toBe(2)
    rmSync(`${file}.tmp.${process.pid}`, { recursive: true, force: true })
    await c.flush()
    expect(JSON.parse(readFileSync(file, "utf8")).totals.same).toBe(2)
  })
  it("a file that is not a counts file is put aside, counting begins again, and the report says so", async () => {
    for (const bad of ["{ not json", JSON.stringify({ version: 1, since: "x", dropped: 0, rows: [{ kind: "same", to: "a", count: -1, first: "x", last: "x" }] }), JSON.stringify({ version: 2, rows: [] }), JSON.stringify({ version: 1, since: "x", dropped: 0, rows: [{ kind: "bogus", to: "a", count: 1, first: "x", last: "x" }] })]) {
      rmSync(join(dir, "state"), { recursive: true, force: true }); mkdirSync(join(dir, "state"), { recursive: true })
      writeFileSync(file, bad)
      const c = counter()
      c.note(req({ referer: page("@acme/front") }), door("@acme/front"))
      await c.flush()
      expect(readFileSync(`${file}.corrupt`, "utf8")).toBe(bad)
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ totals: { same: 1 }, setAside: `${file}.corrupt` })
      expect(await c.read()).toMatchObject({ totals: { same: 1 }, setAside: `${file}.corrupt` })
    }
  })
  it("a file that cannot be read now (not absent, not corrupt) is not overwritten: nothing is written, the counts wait", async () => {
    mkdirSync(file, { recursive: true }) // reading a folder fails with EISDIR
    const c = counter()
    c.note(req({ referer: page("@acme/front") }), door("@acme/front"))
    await expect(c.flush()).resolves.toBeUndefined()
    expect(existsSync(`${file}.corrupt`)).toBe(false)
    expect(statSync(file).isDirectory()).toBe(true)
    await expect(c.read()).rejects.toThrow()
    rmSync(file, { recursive: true, force: true })
    await c.flush()
    expect(JSON.parse(readFileSync(file, "utf8")).totals.same).toBe(1)
  })
  it("with no file, nothing is written anywhere and the counts stay in memory", async () => {
    const c = counter({ file: undefined })
    c.note(req({ referer: page("@acme/front") }), door("@acme/front"))
    await c.flush()
    expect(existsSync(dir) && existsSync(join(dir, "state"))).toBe(false)
    expect((await c.read()).totals.same).toBe(1)
  })
  it("behind a tunnel or proxy the page's address is the public one, not `Host`: it is still the page of an app", async () => {
    const c = counter()
    const viaTunnel = (referer: string) => ({ method: "POST", url: "/", headers: { host: "127.0.0.1:18790", "x-forwarded-host": "pages.example.com", "x-forwarded-proto": "https", referer, origin: "https://pages.example.com" } }) as never
    c.note(viaTunnel(`https://pages.example.com/apps/${enc("@acme/front")}/ui/`), door("@acme/ledger"))
    c.note(viaTunnel(`https://other.example.com/apps/${enc("@acme/front")}/ui/`), door("@acme/ledger"))
    const r = await c.read()
    expect(r.rows).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "other", from: "@acme/front", to: "@acme/ledger", count: 1 }), expect.objectContaining({ kind: "unknown", to: "@acme/ledger", count: 1 })]))
  })
  it("`note` never throws on a request it cannot read", () => {
    const c = counter()
    expect(() => c.note({ method: "POST", headers: {} } as never, "/apps/%E0%A4%A/tool-call")).not.toThrow()
    expect(() => c.note(undefined as never, "/apps/x/tool-call")).not.toThrow()
  })
})
