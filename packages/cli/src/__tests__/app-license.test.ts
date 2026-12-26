/**
 * `app license add` and `app install --license`, with a real server for the
 * catalog and the license address, and a real store on disk. The daemon is a
 * stand-in that records what it is asked. After each test, the entitlement and
 * its address are looked for in everything the commands wrote or sent.
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const daemon = vi.hoisted(() => ({ calls: [] as { name: string; arguments: Record<string, unknown> }[] }))
vi.mock("../app-serve.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../app-serve.js")>()),
  resolveDaemonMcpUrl: async () => "http://127.0.0.1:18790/mcp",
  createDaemonMcpClientGetter: () => async () => ({
    callTool: async (req: { name: string; arguments: Record<string, unknown> }) => {
      daemon.calls.push(req)
      return { content: [{ type: "text", text: "{}" }] }
    },
  }),
}))

import { runApp } from "../commands/app.js"
import { runAppLicense, type LicenseDeps } from "../commands/app-license.js"

const APP = "@acme/reports"
const HOME = "https://apps.acme.example"
const CATALOG = `${HOME}/catalog.json`
const ADDRESS = `${HOME}/licenses/adr3ss-s3cret`
const PACKAGE = { url: `${HOME}/reports.agentapp`, sha256: "a".repeat(64), version: "2.0.0" }

interface Signer {
  key: { keyId: string; publicKey: string }
  privateKey: KeyObject
}
function signer(keyId: string): Signer {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return { key: { keyId, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64") }, privateKey }
}
function mint(by: Signer, claims: Record<string, unknown> = {}): string {
  const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url")
  const body = { jti: "lic_0001", sub: "buyer_0001", iat: 1_798_761_600, app: APP, edition: "personal", seats: 3, updatesUntil: 1_830_297_599, catalog: CATALOG, ...claims }
  const signed = `${b64({ alg: "EdDSA", typ: "agentproto-entitlement+jwt", kid: by.key.keyId })}.${b64(body)}`
  return `${signed}.${sign(null, Buffer.from(signed), by.privateKey).toString("base64url")}`
}
const fingerprintOf = (...by: Signer[]): string =>
  `sha256:${createHash("sha256").update(by.map(s => JSON.stringify([s.key.keyId, s.key.publicKey])).sort().join("\n")).digest("hex")}`

const acme = signer("acme-1")
const token = mint(acme)
const print = fingerprintOf(acme)

describe("app license add, app install --license", () => {
  let home: string
  let server: Server
  let pages: Map<string, { status?: number; body?: string; location?: string }>
  let written: string[]
  let asked: string[]
  let requests: string[]
  const before = { HOME: process.env.HOME, AGENTPROTO_HOME: process.env.AGENTPROTO_HOME, SESSION: process.env.AGENTPROTO_SESSION_ID }

  const catalogText = (keys: Signer[] = [acme], over: Record<string, unknown> = {}): string =>
    JSON.stringify({
      schema: "app-catalog/v1",
      keys: keys.map(k => k.key),
      entries: [{ appId: APP, version: "2.0.0", releasedAt: "2027-06-01", entitlement: { required: true, purchaseUrl: `${HOME}/buy` }, source: { kind: "agentapp", ...PACKAGE }, ...over }],
    })
  const configure = (...urls: string[]): Promise<void> =>
    writeFile(join(home, ".agentproto", "config.json"), JSON.stringify({ catalog: { defaultSource: false, sources: urls.map(url => ({ url })) } }))

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "app-license-"))
    process.env.HOME = home
    delete process.env.AGENTPROTO_HOME
    delete process.env.AGENTPROTO_SESSION_ID
    
    await mkdir(join(home, ".agentproto"))
    await configure(CATALOG)
    written = []
    asked = []
    requests = []
    daemon.calls.length = 0
    pages = new Map([
      [CATALOG, { body: catalogText() }],
      [ADDRESS, { body: `${token}\n` }],
    ])
    server = createServer((req, res) => {
      const url = `${String(req.headers["x-test-origin"])}${req.url}`
      requests.push(url)
      const page = pages.get(url)
      if (page === undefined) return void res.writeHead(404).end()
      if (page.location !== undefined) return void res.writeHead(302, { location: page.location }).end()
      res.writeHead(page.status ?? 200).end(page.body ?? "")
    })
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
    const { port } = server.address() as AddressInfo
    const real = globalThis.fetch
    // Every https origin is served by the one local server.
    vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const headers = new Headers(init?.headers)
      headers.set("x-test-origin", url.origin)
      return real(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...init, headers })
    })
    for (const s of [process.stdout, process.stderr]) vi.spyOn(s, "write").mockImplementation(chunk => written.push(String(chunk)) > 0)
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a) => void written.push(a.map(String).join(" ")))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    const restore = (name: string, value: string | undefined): void => void (value === undefined ? delete process.env[name] : (process.env[name] = value))
    restore("HOME", before.HOME)
    restore("AGENTPROTO_HOME", before.AGENTPROTO_HOME)
    restore("AGENTPROTO_SESSION_ID", before.SESSION)
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    await rm(home, { recursive: true, force: true })
    const all = [...written, ...asked, JSON.stringify(daemon.calls)].join("\n")
    expect(written.length).toBeGreaterThan(0)
    for (const secret of [token.split(".")[1] as string, token.split(".")[2] as string, "adr3ss-s3cret"]) expect(all).not.toContain(secret)
  })

  const said = (): string => written.join("")
  const terminal = (answer: string, input = token): Partial<LicenseDeps> => ({
    interactive: () => true,
    ask: async question => (asked.push(question), answer),
    readInput: async () => input,
  })
  const pipe = (input: string): Partial<LicenseDeps> => ({ interactive: () => false, readInput: async () => input })
  const recorded = async (): Promise<string | undefined> => {
    const dir = join(home, ".agentproto", "entitlements")
    if (!existsSync(dir)) return undefined
    const names = (await readdir(dir, { recursive: true, withFileTypes: true })).filter(f => f.isFile())
    const texts = await Promise.all(names.map(f => readFile(join(f.parentPath, f.name), "utf8")))
    return texts.find(t => t.includes(token))
  }
  const file = async (text = token): Promise<string> => {
    const path = join(home, "license.txt")
    await writeFile(path, `${text}\n`)
    return path
  }

  it.each(["address", "file", "prompt", "address in the prompt", "typed"] as const)("records a license from: %s", async kind => {
    const source = { address: ADDRESS, file: await file(), prompt: "-", "address in the prompt": "-", typed: token }[kind]
    const code = await runAppLicense(["add", APP, source], terminal("yes", kind === "prompt" ? token : ADDRESS))
    expect(code, said()).toBe(0)
    expect(await recorded()).toBeDefined()
    // The address and the fingerprint were on the screen before the question.
    expect(said()).toContain(CATALOG)
    expect(said()).toContain(print)
    expect(asked).toHaveLength(1)
    expect(said().includes("shell history")).toBe(kind === "typed")
  })

  it("reads the address of a publisher that answers in JSON", async () => {
    pages.set(ADDRESS, { body: JSON.stringify({ entitlement: token }) })
    expect(await runAppLicense(["add", APP, ADDRESS], terminal("yes")), said()).toBe(0)
    expect(await recorded()).toBeDefined()
  })

  it("the question says that the catalog will be read from now on", async () => {
    let before = ""
    await runAppLicense(["add", APP, await file()], { ...terminal("no"), ask: async () => ((before = said()), "no") })
    expect(before).toMatch(/also adds this catalog to the ones agentproto reads from now on/)
  })

  it.each(["", "y", "no", "YES"])("records nothing when the answer is %j", async answer => {
    expect(await runAppLicense(["add", APP, await file()], terminal(answer))).toBe(1)
    expect(existsSync(join(home, ".agentproto", "entitlements"))).toBe(false)
  })

  it("without a terminal there is no implicit yes: only the exact fingerprint", async () => {
    expect(await runAppLicense(["add", APP, "-"], pipe(token))).toBe(1)
    expect(said()).toMatch(/there is no terminal to ask/)
    expect(said()).toContain(print)
    expect(await runAppLicense(["add", APP, "-", "--trust-publisher", print.slice(0, -1)], pipe(token))).toBe(1)
    expect(await recorded()).toBeUndefined()
    expect(await runAppLicense(["add", APP, "-", "--trust-publisher", print], pipe(token)), said()).toBe(0)
    expect(await recorded()).toBeDefined()
  })

  it("an agent session cannot confirm, whatever it passes", async () => {
    const env = { AGENTPROTO_SESSION_ID: "sess_1" }
    expect(await runAppLicense(["add", APP, await file(), "--trust-publisher", print], { ...terminal("yes"), env })).toBe(1)
    expect(said()).toMatch(/not from an agent session/)
    expect(asked).toEqual([])
    expect(await recorded()).toBeUndefined()
  })

  it("a confirmed publisher is not asked about again, until its keys change", async () => {
    await runAppLicense(["add", APP, await file()], terminal("yes"))
    expect(await runAppLicense(["add", APP, await file()], terminal("no"))).toBe(0)
    expect(asked).toHaveLength(1)
    const next = signer("acme-2")
    pages.set(CATALOG, { body: catalogText([next]) })
    expect(await runAppLicense(["add", APP, await file(mint(next))], terminal("no"))).toBe(1)
    expect(said()).toMatch(/not the ones you confirmed/)
    expect(said()).toContain(fingerprintOf(next))
    expect(await recorded()).toBeDefined()
  })

  it("keys that change between the question and the answer are refused", async () => {
    const deps = terminal("yes")
    const code = await runAppLicense(["add", APP, await file()], { ...deps, ask: async () => (pages.set(CATALOG, { body: catalogText([acme, signer("acme-2")]) }), "yes") })
    expect(code).toBe(1)
    expect(await recorded()).toBeUndefined()
  })

  it("the catalog comes from the registered ones, a listing of one, or --catalog; never from the license", async () => {
    await configure()
    expect(await runAppLicense(["add", APP, await file()], terminal("yes"))).toBe(1)
    expect(said()).toMatch(/no registered catalog sells @acme\/reports/)
    expect(requests).toEqual([])
    expect(said()).not.toContain(CATALOG)

    const shop = "https://shop.example/catalog.json"
    pages.set(shop, { body: JSON.stringify({ schema: "app-catalog/v1", entries: [{ appId: APP, publisherCatalogUrl: CATALOG, entitlement: { required: true, purchaseUrl: `${HOME}/buy` } }] }) })
    await configure(shop)
    expect(await runAppLicense(["add", APP, await file()], terminal("no"))).toBe(1)
    expect(said()).toContain(CATALOG)

    await configure()
    expect(await runAppLicense(["add", APP, await file(), "--catalog", CATALOG], terminal("yes")), said()).toBe(0)
    // Once confirmed, the publisher is a registered catalog.
    expect(await runAppLicense(["add", APP, await file()], terminal("no")), said()).toBe(0)
  })

  it("two catalogs that sell the app: the user chooses", async () => {
    const other = "https://other.example/catalog.json"
    pages.set(other, { body: catalogText([signer("other")]) })
    await configure(CATALOG, other)
    expect(await runAppLicense(["add", APP, await file()], terminal("yes"))).toBe(1)
    expect(said()).toMatch(/several catalogs/)
    const hostile = "https://other.example/$(id);x'"
    pages.set(hostile, { body: catalogText([signer("other")]) })
    await configure(CATALOG, hostile)
    expect(await runAppLicense(["add", APP, await file()], terminal("yes"))).toBe(1)
    const lines = said().split("\n")
    expect(lines.find(l => l.includes("$(id)"))).toMatch(/do not paste/)
    expect(lines.filter(l => l.includes(CATALOG)).every(l => !l.includes("do not paste"))).toBe(true)
    await configure(CATALOG, other)
    // The license of one publisher is not taken for another one.
    expect(await runAppLicense(["add", APP, await file(), "--catalog", other], terminal("yes"))).toBe(1)
    expect(asked).toEqual([])
    expect(await recorded()).toBeUndefined()
  })

  it("a license address that fails is not named", async () => {
    for (const page of [{ status: 404 }, { status: 410 }, { status: 500 }, { body: "<html>adr3ss-s3cret</html>" }, { body: '{"error":"adr3ss-s3cret"}' }, { body: "null" }, { body: "a.b.c".repeat(10_000) }, { location: "http://plain.example/adr3ss-s3cret" }]) {
      pages.set(ADDRESS, page)
      expect(await runAppLicense(["add", APP, ADDRESS], terminal("yes"))).toBe(1)
    }
    expect(said()).toMatch(/HTTP 410; it may have expired/)
    expect(await runAppLicense(["add", APP, ADDRESS.replace("https", "http")], terminal("yes"))).toBe(1)
    expect(await runAppLicense(["add", APP, `${home}/adr3ss-s3cret`], terminal("yes"))).toBe(1)
    expect(await runAppLicense(["add", APP, ADDRESS, "--nope"], terminal("yes"))).toBe(2)
    expect(await runAppLicense(["add", APP, ADDRESS, ADDRESS], terminal("yes"))).toBe(2)
    expect(asked).toEqual([])
    expect(await recorded()).toBeUndefined()
  })

  it("a license that does not cover the listed version is recorded, and says so", async () => {
    pages.set(CATALOG, { body: catalogText([acme], { releasedAt: "2028-06-01" }) })
    expect(await runAppLicense(["add", APP, await file()], terminal("yes"))).toBe(0)
    expect(said()).toMatch(/cannot be installed: this version was released after/)
    expect(await recorded()).toBeDefined()
  })

  it("app license add keeps the license of the installed edition; app install --license changes edition", async () => {
    const agency = mint(acme, { jti: "lic_0002", edition: "agency" })
    const apps = (license?: object): Promise<void> =>
      writeFile(join(home, ".agentproto", "apps.json"), JSON.stringify({ apps: [{ appId: APP, dir: join(home, "app"), ...(license ? { license } : {}) }] }))
    const listing = (editions: string[]) => pages.set(CATALOG, { body: catalogText([acme], { entitlement: { required: true, purchaseUrl: `${HOME}/buy`, editions } }) })
    listing(["personal"])
    expect(await runAppLicense(["add", APP, await file()], terminal("yes")), said()).toBe(0)
    await apps({ licenseId: "lic_0001", editions: ["personal"] })
    listing(["agency"])
    expect(await runAppLicense(["add", APP, await file(agency)], terminal("yes"))).toBe(1)
    expect(said()).toMatch(/another edition of the app than the installed one/)
    expect(await recorded()).toBeDefined()
    expect(await runApp(["install", APP, "--license", await file(agency)]), said()).toBe(0)
    expect(await recorded()).toBeUndefined()
    expect(daemon.calls.at(-1)?.name).toBe("app_install")
  })

  it("text from a catalog cannot drive the terminal", async () => {
    pages.set(CATALOG, { body: catalogText([acme], { appId: "@acme/other" }) })
    expect(await runAppLicense(["add", APP, "-", "--catalog", CATALOG], terminal("yes"))).toBe(1)
    expect(await runAppLicense(["add", APP, "-", "--catalog", "https://x.example/\u001b[2J"], terminal("yes"))).toBe(1)
    expect(said()).not.toContain("\u001b")
  })

  it("app install --license records, then gives the daemon the package and its catalog, never the license", async () => {
    const code = await runApp(["install", APP, "--license", ADDRESS, "--trust-publisher", print])
    expect(code, said()).toBe(0)
    expect(await recorded()).toBeDefined()
    expect(daemon.calls).toEqual([
      { name: "app_catalog", arguments: { refresh: true } },
      { name: "app_install", arguments: { url: PACKAGE.url, sha256: PACKAGE.sha256, catalogUrl: CATALOG } },
    ])
  })

  it("app install --license refused: the daemon is not asked for anything", async () => {
    pages.set(ADDRESS, { body: mint(signer("someone")) })
    expect(await runApp(["install", APP, "--license", ADDRESS, "--trust-publisher", print])).toBe(1)
    for (const args of [
      [APP, "--license"],
      [APP, "--catalog", CATALOG],
      ["https://apps.acme.example/x.agentapp", "--license", ADDRESS],
      [APP, "--license", ADDRESS, "--sha256", "a".repeat(64)],
    ]) {
      expect(await runApp(["install", ...args])).toBe(2)
    }
    expect(daemon.calls).toEqual([])
  })

  it("app license is reachable from the app verb, and its help warns about the shell history", async () => {
    expect(await runApp(["license", "--help"])).toBe(0)
    expect(said()).toMatch(/shell history/)
    expect(await runApp(["license", "add"])).toBe(2)
  })
})
