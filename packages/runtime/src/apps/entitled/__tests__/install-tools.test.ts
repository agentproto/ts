/**
 * The install tools with a paid app: a real server for the catalog and the
 * package, a real pack, a real store on disk. The last word of every test is
 * the same: the entitlement is in no result and no log.
 */
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { packApp } from "@agentproto/app"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createSessionsRegistry } from "../../../sessions/sessions.js"
import { createRemoteCatalogClient } from "../../catalog.js"
import { createAppRegistry, type AppRegistry } from "../../registry.js"
import { registerAppTools } from "../../tools.js"
import { createEntitlementStore, type EntitlementStore } from "../store.js"
import { APP, CATALOG, mint, signer } from "./fixtures.js"

const HOME = "https://apps.acme.example"
const acme = signer("acme-1")
const token = mint(acme)

interface Release {
  readonly version: string
  readonly url: string
  readonly sha256: string
  readonly archiveSha256: string
  readonly releasedAt: string
}

describe("install tools and a paid app", { timeout: 60_000 }, () => {
  let root: string
  let store: EntitlementStore
  let appRegistry: AppRegistry
  let client: Client
  let server: Server
  let packages: Map<string, Buffer>
  let catalog: string
  let catalogPath: string
  let accepted: (authorization: string | undefined) => number
  let downloads: { path: string; authorization: string | undefined }[]
  let sources: { url: string }[]
  let outputs: string[]
  let latest: { status?: number; body?: string; location?: string } | undefined
  let latestAsked: (string | undefined)[]
  /** A package the publisher refuses to everyone. */
  let refusedPath: string | undefined
  /** Requests that left for another origin, with what they carried. */
  let elsewhere: { url: string; authorization: string | null }[]
  const logs: string[] = []

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "paid-install-"))
    store = createEntitlementStore(join(root, "entitlements"))
    appRegistry = createAppRegistry()
    packages = new Map()
    downloads = []
    outputs = []
    latest = undefined
    refusedPath = undefined
    latestAsked = []
    elsewhere = []
    catalogPath = "/catalog.json"
    logs.length = 0
    sources = [{ url: CATALOG }]
    accepted = authorization => (authorization === `Bearer ${token}` ? 200 : authorization === undefined ? 401 : 403)
    for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a) => void logs.push(a.map(String).join(" ")))
    for (const s of [process.stdout, process.stderr]) vi.spyOn(s, "write").mockImplementation(chunk => logs.push(String(chunk)) > 0)
    server = createServer((req, res) => {
      const path = req.url ?? ""
      if (path === catalogPath) return void res.end(catalog)
      if (path === "/latest-covered") {
        latestAsked.push(req.headers.authorization)
        return void res.writeHead(latest?.status ?? (latest === undefined ? 404 : 200), latest?.location !== undefined ? { location: latest.location } : {}).end(latest?.body ?? "{}")
      }
      if (path === refusedPath) {
        downloads.push({ path, authorization: req.headers.authorization })
        return void res.writeHead(403).end("no")
      }
      const body = packages.get(path)
      if (body === undefined) return void res.writeHead(404).end()
      downloads.push({ path, authorization: req.headers.authorization })
      const status = accepted(req.headers.authorization)
      res.writeHead(status).end(status === 200 ? body : "no")
    })
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
    const { port } = server.address() as AddressInfo
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.origin !== HOME) {
        elsewhere.push({ url: url.href, authorization: new Headers(init?.headers).get("authorization") })
        throw new Error(`unexpected origin ${url.origin}`)
      }
      return fetch(`http://127.0.0.1:${port}${url.pathname}`, init)
    }) as typeof fetch
    const mcp = new McpServer({ name: "t", version: "0.0.0" })
    registerAppTools(mcp, {
      registry: createSessionsRegistry({ persist: false }),
      listRegisteredToolIds: async () => [],
      appRegistry,
      appsDir: join(root, "state", "apps"),
      resolveAgentAdapter: async () => null,
      loadCatalogConfig: async () => ({ catalog: { defaultSource: false, sources } }),
      catalogPath: join(root, "app-catalog.json"),
      // No cache in memory: a test publishes, then asks.
      remoteCatalog: createRemoteCatalogClient({ fetchImpl, ttlMs: 0, cacheDir: join(root, "cache") }),
      entitlements: { store, fetchImpl },
    } as Parameters<typeof registerAppTools>[1])
    const [ct, st] = InMemoryTransport.createLinkedPair()
    await mcp.connect(st)
    client = new Client({ name: "c", version: "0.0.0" })
    await client.connect(ct)
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    await client.close()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    await rm(root, { recursive: true, force: true })
    const said = [...outputs, ...logs].join("\n")
    for (const part of [token, token.split(".")[1] as string, token.split(".")[2] as string, "Bearer"]) expect(said).not.toContain(part)
  })

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    const text = res.content.map(c => c.text).join("\n")
    outputs.push(text)
    return { isError: res.isError === true, text, body: JSON.parse(text) as Record<string, any> }
  }

  async function release(version: string, releasedAt = "2027-06-01"): Promise<Release> {
    const dir = join(root, `src-${version}`)
    await mkdir(join(dir, ".agentproto"), { recursive: true })
    await writeFile(join(dir, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "${APP}"\nname: Reports\nversion: ${version}\ndescription: Reports.\nagents: []\nworkflows: []\nui:\n  path: .agentproto/ui/index.html\n---\n`)
    await mkdir(join(dir, ".agentproto", "ui"))
    await writeFile(join(dir, ".agentproto", "ui", "index.html"), "<html></html>")
    const packed = await packApp({ appDir: dir, out: join(root, `reports-${version}.agentapp`) })
    const file = await readFile(packed.file)
    packages.set(`/reports-${version}.agentapp`, file)
    return { version, releasedAt, url: `${HOME}/reports-${version}.agentapp`, sha256: packed.manifest.sha256, archiveSha256: createHash("sha256").update(file).digest("hex") }
  }
  const entryOf = (r: Release, listing: Record<string, unknown> = {}) => ({
    appId: APP,
    version: r.version,
    releasedAt: r.releasedAt,
    entitlement: { required: true, purchaseUrl: `${HOME}/buy`, ...listing },
    source: { kind: "agentapp", url: r.url, sha256: r.sha256, version: r.version, archiveSha256: r.archiveSha256 },
  })
  const publish = (r: Release, keys = [acme], more: Record<string, unknown> = {}): void => {
    catalog = JSON.stringify({ schema: "app-catalog/v1", keys: keys.map(k => k.key), entries: [entryOf(r)], ...more })
  }
  /** The listed version came out after the update window; the publisher says where to ask for a covered one. */
  const publishUncovered = async (latestCoveredUrl = `${HOME}/latest-covered`): Promise<Release> => {
    const listed = await release("3.0.0", "2028-06-01")
    publish(listed, [acme], { latestCoveredUrl })
    return listed
  }
  const RENEWAL = { url: `${HOME}/buy`, licenseId: "lic_0001" }
  const licensed = async (): Promise<void> => {
    await store.writePublisherKeys(CATALOG, [acme.key])
    await store.writeToken(APP, token)
  }
  const licenseFile = async (text = token): Promise<string> => {
    const path = join(root, "license.txt")
    await writeFile(path, `${text}\n`)
    return path
  }
  const from = (r: Release) => ({ url: r.url, sha256: r.sha256, catalogUrl: CATALOG })
  const install = async (r: Release, more: Record<string, unknown> = {}) => call("app_install", { ...from(r), ...more })

  it("installs with the recorded entitlement; the record notes the license id and where the app is sold, never the buyer", async () => {
    const r = await release("1.0.0")
    publish(r)
    await licensed()
    const res = await install(r)
    expect(res.isError, res.text).toBe(false)
    expect(downloads).toEqual([{ path: "/reports-1.0.0.agentapp", authorization: `Bearer ${token}` }])
    expect(appRegistry.getApp(APP)).toMatchObject({ version: "1.0.0", license: { licenseId: "lic_0001" }, source: { catalogId: { url: CATALOG } } })
    expect(appRegistry.getApp(APP)?.license).toEqual({ licenseId: "lic_0001", purchaseUrl: `${HOME}/buy` })
    expect(JSON.stringify(appRegistry.getApp(APP))).not.toMatch(/buyer_secret|Bearer/)
  })

  it("without an entitlement: refused before any download, with where to buy it", async () => {
    const r = await release("1.0.0")
    publish(r)
    const res = await install(r)
    expect(res).toMatchObject({ isError: true, body: { errorCode: "entitlement-required", error: expect.stringContaining(`${HOME}/buy`) } })
    expect(downloads).toEqual([])
    expect(appRegistry.listApps()).toEqual([])
    expect(existsSync(join(root, "state", "apps"))).toBe(false)
  })

  it("a license file for a publisher already confirmed is recorded, then used", async () => {
    const r = await release("1.0.0")
    publish(r)
    await store.writePublisherKeys(CATALOG, [acme.key])
    const res = await install(r, { licenseFile: await licenseFile() })
    expect(res.isError, res.text).toBe(false)
    expect(await store.readToken(APP)).toEqual({ status: "ok", token })
  })

  it("a secret of the host is not read as a license file", async () => {
    const r = await release("1.0.0")
    publish(r)
    const res = await install(r, { licenseFile: join(homedir(), ".agentproto", "config.json") })
    expect(res.isError).toBe(true)
    expect(res.text).toContain("no tool reads or copies it")
  })

  it("a new publisher is never confirmed by a tool call: nothing is written, the user is given the command", async () => {
    const r = await release("1.0.0")
    publish(r)
    const res = await install(r, { licenseFile: await licenseFile() })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/only the user can confirm it/)
    expect(res.body.error).toContain(`agentproto app license add "${APP}" --catalog "${CATALOG}"`)
    expect(existsSync(join(root, "entitlements"))).toBe(false)
    expect(downloads).toEqual([])
  })

  it.each(["/$(id);x", "/it's"])("a catalog at %s is never put in the command given to the user", async path => {
    const hostile = new URL(`${HOME}${path}`).href
    const r = await release("1.0.0")
    publish(r)
    catalogPath = new URL(hostile).pathname
    const res = await call("app_install", { ...from(r), catalogUrl: hostile, licenseFile: await licenseFile(mint(acme, { catalog: hostile })) })
    expect(res.body, res.text).toMatchObject({ errorCode: "entitlement-invalid", error: expect.stringMatching(/only the user can confirm it.*catalog\.sources.*app license add "@acme\/reports"\.$/) })
    expect(res.text).not.toContain(path)
  })

  it("a publisher whose keys changed has to be confirmed again", async () => {
    const r = await release("1.0.0")
    const next = signer("acme-2")
    publish(r, [next])
    await store.writePublisherKeys(CATALOG, [acme.key])
    const res = await install(r, { licenseFile: await licenseFile(mint(next)) })
    expect(res.text).toMatch(/keys changed/)
    expect(await store.readPublisherKeys(CATALOG)).toEqual({ status: "ok", keys: [acme.key] })
    expect(await store.readToken(APP)).toEqual({ status: "absent" })
  })

  it("bad license files are refused without being quoted", async () => {
    const r = await release("1.0.0")
    publish(r)
    await store.writePublisherKeys(CATALOG, [acme.key])
    const forged = `${token.slice(0, -8)}AAAAAAAA`
    expect(await install(r, { licenseFile: await licenseFile(forged) })).toMatchObject({ isError: true, body: { errorCode: "entitlement-invalid" } })
    expect(outputs.at(-1)).not.toContain(forged.split(".")[1])
    expect((await install(r, { licenseFile: await licenseFile("not a private note") })).text).not.toContain("private note")
    expect((await install(r, { licenseFile: join(root, "absent.txt") })).text).toMatch(/ENOENT/)
    expect((await install(r, { licenseFile: "license.txt" })).text).toMatch(/absolute path/)
    // The entitlement itself, passed where a path goes: not repeated either.
    expect((await install(r, { licenseFile: token })).text).toMatch(/absolute path/)
    expect((await call("app_install", { url: r.url, licenseFile: await licenseFile() })).text).toMatch(/catalogUrl/)
    expect(await store.readToken(APP)).toEqual({ status: "absent" })
    expect(downloads).toEqual([])
  })

  it("an entitlement with an unknown condition is refused as unsupported", async () => {
    const r = await release("1.0.0")
    publish(r)
    await licensed()
    await store.writeToken(APP, mint(acme, { req: ["phase-of-the-moon"] }))
    expect(await install(r)).toMatchObject({ isError: true, body: { errorCode: "entitlement-unsupported", error: expect.stringMatching(/update agentproto/) } })
    expect(downloads).toEqual([])
  })

  it.each([401, 403])("a %d says what to do, asks once and keeps the entitlement and the installed app", async status => {
    const v1 = await release("1.0.0")
    publish(v1)
    await licensed()
    await install(v1)
    const before = appRegistry.getApp(APP)
    const v2 = await release("2.0.0")
    publish(v2)
    accepted = () => status
    downloads.length = 0
    const res = await call("app_resync", { appId: APP })
    expect(res.isError).toBe(true)
    expect(res.text).toMatch(/did not accept the entitlement/)
    expect(downloads).toHaveLength(1)
    expect(appRegistry.getApp(APP)).toEqual(before)
    expect(await readFile(join(before?.dir as string, ".agentproto", "APP.md"), "utf8")).toContain("version: 1.0.0")
    expect(await store.readToken(APP)).toEqual({ status: "ok", token })
  })

  it("an update the entitlement does not cover leaves the app and its data; a covered one passes", async () => {
    const v1 = await release("1.0.0")
    publish(v1)
    await licensed()
    await install(v1)
    const before = appRegistry.getApp(APP)
    const note = join(before?.dataDir as string, "note.txt")
    await mkdir(before?.dataDir as string, { recursive: true })
    await writeFile(note, "mine")
    downloads.length = 0

    publish(await release("3.0.0", "2028-06-01"))
    for (const [tool, args] of [["app_resync", { appId: APP }], ["app_provision", { appId: APP, catalogUrl: CATALOG }]] as const) {
      const res = await call(tool, args)
      expect(res.text).toContain("entitlement-version-not-covered")
      expect(appRegistry.getApp(APP)).toEqual(before)
    }
    expect(JSON.parse(outputs.at(-1) as string)).toMatchObject({ action: "kept", reason: "refused", refusal: { code: "entitlement-version-not-covered" } })
    expect(downloads).toEqual([])
    expect(await readFile(note, "utf8")).toBe("mine")

    publish(await release("2.0.0"))
    const res = await call("app_resync", { appId: APP })
    expect(res.body, res.text).toMatchObject({ changed: true })
    expect(appRegistry.getApp(APP)).toMatchObject({ version: "2.0.0", license: { licenseId: "lic_0001" } })
    expect(await readFile(note, "utf8")).toBe("mine")
  })

  it("a catalog that cannot be read changes nothing, and the package is not asked for without its catalog", async () => {
    const v1 = await release("1.0.0")
    publish(v1)
    await licensed()
    await install(v1)
    const before = appRegistry.getApp(APP)
    downloads.length = 0
    catalog = "not json"
    const res = await call("app_resync", { appId: APP })
    expect(res).toMatchObject({ isError: true, body: { error: expect.stringMatching(/nothing was changed/) } })
    expect(downloads).toEqual([])
    expect(appRegistry.getApp(APP)).toEqual(before)
  })

  it("app_provision and app_install_plan refuse an app without its entitlement, and pass with it", async () => {
    publish(await release("1.0.0"))
    expect((await call("app_install_plan", { appId: APP })).body).toMatchObject({ installable: false, problems: [{ code: "refused", appId: APP, refusalCode: "entitlement-required" }] })
    expect((await call("app_provision", { appId: APP })).body).toMatchObject({ action: "refused", refusal: { code: "entitlement-required" } })
    expect(downloads).toEqual([])
    await licensed()
    expect((await call("app_install_plan", { appId: APP })).body).toMatchObject({ installable: true })
    expect((await call("app_provision", { appId: APP })).body).toMatchObject({ action: "installed" })
    expect(appRegistry.getApp(APP)?.license).toEqual({ licenseId: "lic_0001", purchaseUrl: `${HOME}/buy` })
  })

  it("app_install_plan_apply installs with the entitlement, and refuses when it is gone since the plan", async () => {
    publish(await release("1.0.0"))
    await licensed()
    const plan = async (): Promise<string> => (await call("app_install_plan", { appId: APP })).body.planToken
    const early = await plan()
    await store.writeToken(APP, mint(signer("someone")))
    expect(await call("app_install_plan_apply", { planToken: early })).toMatchObject({ isError: true, body: { errorCode: "refused", error: expect.stringMatching(/Nothing was installed/) } })
    expect(downloads).toEqual([])
    expect(appRegistry.listApps()).toEqual([])
    await store.writeToken(APP, token)
    const res = await call("app_install_plan_apply", { planToken: await plan() })
    expect(res.isError, res.text).toBe(false)
    expect(downloads).toEqual([{ path: "/reports-1.0.0.agentapp", authorization: `Bearer ${token}` }])
    expect(appRegistry.getApp(APP)).toMatchObject({ license: { licenseId: "lic_0001" }, source: { catalogId: { url: CATALOG } } })
  })

  it("the catalog of a confirmed publisher is read without being configured", async () => {
    sources = []
    const r = await release("1.0.0")
    publish(r)
    expect((await call("app_provision", { appId: APP })).isError).toBe(true)
    expect((await install(r)).isError).toBe(true)
    await licensed()
    expect((await call("app_provision", { appId: APP })).body).toMatchObject({ action: "installed" })
    expect((await install(r)).isError).toBe(false)
    publish(await release("2.0.0"))
    expect((await call("app_updates", {})).body).toMatchObject({ updates: [{ appId: APP, to: { version: "2.0.0" } }] })
  })

  it("uninstalling keeps the entitlement: the app installs again", async () => {
    const r = await release("1.0.0")
    publish(r)
    await licensed()
    await install(r)
    expect((await call("app_uninstall", { appId: APP })).isError).toBe(false)
    expect(appRegistry.getApp(APP)).toBeUndefined()
    expect(await store.readToken(APP)).toEqual({ status: "ok", token })
    expect((await install(r)).isError).toBe(false)
  })

  it("a package of the listed address that is another version is refused", async () => {
    const r = await release("1.0.0")
    const other = await release("9.0.0")
    publish({ ...r, sha256: other.sha256, archiveSha256: other.archiveSha256 })
    packages.set("/reports-1.0.0.agentapp", packages.get("/reports-9.0.0.agentapp") as Buffer)
    await licensed()
    const res = await install({ ...r, sha256: other.sha256 })
    expect(res.isError).toBe(true)
    expect(appRegistry.listApps()).toEqual([])
    expect(await readdir(join(root, "state", "apps"))).toEqual([])
  })

  describe("editions and repairs", () => {
    const list = (r: Release, listing: Record<string, unknown>, more: Record<string, unknown> = {}): void => publish(r, [acme], { entries: [entryOf(r, listing)], ...more })

    it("a package for another edition is refused before any download; one that accepts it notes the editions", async () => {
      const r = await release("1.0.0")
      list(r, { editions: ["agency"] })
      await licensed()
      expect(await install(r)).toMatchObject({ isError: true, body: { errorCode: "entitlement-invalid", error: expect.stringMatching(/another edition/) } })
      expect((await call("app_provision", { appId: APP })).body).toMatchObject({ action: "refused", refusal: { code: "entitlement-invalid" } })
      expect((await call("app_install_plan", { appId: APP })).body).toMatchObject({ installable: false, problems: [{ refusalCode: "entitlement-invalid" }] })
      expect(downloads).toEqual([])
      list(r, { editions: ["agency", "personal"] })
      expect((await install(r)).isError).toBe(false)
      expect(appRegistry.getApp(APP)?.license).toEqual({ licenseId: "lic_0001", editions: ["agency", "personal"], purchaseUrl: `${HOME}/buy` })
    })

    it("an update for another edition leaves the app, even a repair, and no other version is asked for", async () => {
      const v1 = await release("1.0.0")
      publish(v1)
      await licensed()
      await install(v1)
      const before = appRegistry.getApp(APP)
      downloads.length = 0
      for (const releasedAt of ["2027-06-01", "2028-06-01"]) {
        list({ ...(await release(releasedAt === "2027-06-01" ? "2.0.0" : "3.0.0")), releasedAt }, { editions: ["agency"], fix: true }, { latestCoveredUrl: `${HOME}/latest-covered` })
        expect((await call("app_updates", {})).body.updates).toEqual([expect.objectContaining({ covered: false, code: "entitlement-invalid" })])
        expect(await call("app_resync", { appId: APP })).toMatchObject({ isError: true, body: { errorCode: "entitlement-invalid" } })
      }
      expect([downloads, latestAsked]).toEqual([[], []])
      expect(appRegistry.getApp(APP)).toEqual(before)
    })

    it("a license file of another edition is not recorded; one of the edition of the new package is", async () => {
      const v1 = await release("1.0.0")
      list(v1, { editions: ["personal"] })
      await licensed()
      await install(v1)
      const agency = mint(acme, { jti: "lic_0002", edition: "agency" })
      expect(await install(v1, { licenseFile: await licenseFile(agency) })).toMatchObject({ isError: true, body: { errorCode: "entitlement-invalid" } })
      expect(await store.readToken(APP)).toEqual({ status: "ok", token })
      const v2 = await release("2.0.0")
      list(v2, { editions: ["agency"] })
      accepted = () => 200
      const res = await install(v2, { licenseFile: await licenseFile(agency) })
      expect(res.isError, res.text).toBe(false)
      expect(appRegistry.getApp(APP)?.license).toMatchObject({ licenseId: "lic_0002", editions: ["agency"] })
    })

    it("a listed repair is installed after the update window, without asking for a covered version", async () => {
      const v1 = await release("1.0.0")
      publish(v1)
      await licensed()
      await install(v1)
      const repair = await release("1.0.1", "2028-06-01")
      list(repair, {}, { latestCoveredUrl: `${HOME}/latest-covered` })
      expect((await call("app_updates", {})).body.updates).toEqual([expect.objectContaining({ covered: false })])
      expect(latestAsked).toHaveLength(1)
      list(repair, { fix: true }, { latestCoveredUrl: `${HOME}/latest-covered` })
      expect((await call("app_updates", {})).body.updates).toEqual([expect.objectContaining({ covered: true })])
      expect((await call("app_resync", { appId: APP })).body).toMatchObject({ changed: true, version: "1.0.1" })
      expect(latestAsked).toHaveLength(1)
    })

    describe("a listed repair the publisher refuses to this license", () => {
      /** 1.1.0 in place with a data file; the listed repair 3.0.1 answers 403, the other packages are served. */
      const refusedRepair = async (installed: string | null = "1.1.0", releasedAt = "2028-06-01") => {
        await licensed()
        if (installed !== null) {
          const v = await release(installed)
          publish(v)
          await install(v)
        }
        const before = appRegistry.getApp(APP)
        if (before !== undefined) {
          await mkdir(before.dataDir as string, { recursive: true })
          await writeFile(join(before.dataDir as string, "note.txt"), "mine")
        }
        downloads.length = 0
        const listed = await release("3.0.1", releasedAt)
        packages.delete("/reports-3.0.1.agentapp")
        refusedPath = "/reports-3.0.1.agentapp"
        list(listed, { fix: true }, { latestCoveredUrl: `${HOME}/latest-covered` })
        const untouched = async (): Promise<void> => {
          expect(appRegistry.getApp(APP)).toEqual(before)
          expect(await readFile(join(before?.dataDir as string, "note.txt"), "utf8")).toBe("mine")
          expect(await readFile(join(before?.dir as string, ".agentproto", "APP.md"), "utf8")).toContain(`version: ${installed}`)
        }
        return { listed, untouched }
      }

      it("the repair of its own series is asked for once, and installed", async () => {
        await refusedRepair()
        const own = await release("1.1.1", "2028-07-01")
        latest = { body: JSON.stringify(entryOf(own, { fix: true })) }
        const res = await call("app_resync", { appId: APP })
        expect(res.body, res.text).toMatchObject({ changed: true, version: "1.1.1", insteadOf: { version: "3.0.1" }, renewal: RENEWAL })
        expect(latestAsked).toEqual([`Bearer ${token}`])
        expect(downloads.map(d => d.path)).toEqual(["/reports-3.0.1.agentapp", "/reports-1.1.1.agentapp"])
        expect(await readFile(join(appRegistry.getApp(APP)?.dataDir as string, "note.txt"), "utf8")).toBe("mine")
      })

      it("an app that is not there gets the covered version", async () => {
        const { listed } = await refusedRepair(null)
        latest = { body: JSON.stringify(entryOf(await release("1.1.1"))) }
        expect((await install(listed)).body).toMatchObject({ version: "1.1.1", insteadOf: { version: "3.0.1" } })
        expect(latestAsked).toHaveLength(1)
      })

      it("nothing is covered: the installed app stays, and the message says why", async () => {
        const { untouched } = await refusedRepair()
        const res = await call("app_resync", { appId: APP })
        expect(res).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", renewal: RENEWAL } })
        expect(res.body.error).toMatch(/does not give this repair to the license recorded here; an installed version keeps working.*no version this entitlement covers/)
        expect(latestAsked).toHaveLength(1)
        await untouched()
      })

      it.each(["1.1.0", "1.0.9"])("a covered version that is not newer than the installed one (%s) is not installed", async version => {
        const { untouched } = await refusedRepair()
        const same = { version, releasedAt: "2027-06-01", url: `${HOME}/other.agentapp`, sha256: "c".repeat(64), archiveSha256: "c".repeat(64) }
        latest = { body: JSON.stringify(entryOf(same)) }
        expect(await call("app_resync", { appId: APP })).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered" } })
        expect(downloads.map(d => d.path)).toEqual(["/reports-3.0.1.agentapp"])
        await untouched()
      })

      it.each([
        ["another file", { archiveSha256: "b".repeat(64) }, /It was not opened/],
        ["no sum", { archiveSha256: undefined }, /archiveSha256/],
        ["another digest", { sha256: "b".repeat(64) }, /digest mismatch/],
        ["another version", { version: "1.1.2" }, /announces/],
      ] as const)("the covered package is checked like any other: %s", async (_name, wrong, why) => {
        const { untouched } = await refusedRepair()
        latest = { body: JSON.stringify(entryOf({ ...(await release("1.1.1")), ...wrong } as Release)) }
        const res = await call("app_resync", { appId: APP })
        expect(res.isError).toBe(true)
        expect(res.text).toMatch(why)
        expect(latestAsked).toHaveLength(1)
        await untouched()
      })

      it("an answer for another app is not used", async () => {
        const { untouched } = await refusedRepair()
        latest = { body: JSON.stringify({ ...entryOf(await release("1.1.1")), appId: "@acme/other" }) }
        expect((await call("app_resync", { appId: APP })).text).toMatch(/cannot be used/)
        await untouched()
      })

      it("the covered version refused as well: asked once, then it stops", async () => {
        const { untouched } = await refusedRepair()
        latest = { body: JSON.stringify(entryOf(await release("1.1.1", "2028-07-01"), { fix: true })) }
        accepted = () => 403
        expect(await call("app_resync", { appId: APP })).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered" } })
        expect(latestAsked).toHaveLength(1)
        expect(downloads).toHaveLength(2)
        await untouched()
      })

      it("a repair within the update window that is refused is an entitlement not accepted: nothing else is asked", async () => {
        const { untouched } = await refusedRepair("1.1.0", "2027-06-01")
        expect((await call("app_resync", { appId: APP })).text).toMatch(/did not accept the entitlement/)
        expect(latestAsked).toEqual([])
        await untouched()
      })
    })

    it("the repair of an older version is found at the address of the publisher, unless it is for another edition", async () => {
      const v1 = await release("1.1.0")
      publish(v1)
      await licensed()
      await install(v1)
      const before = appRegistry.getApp(APP)
      await publishUncovered()
      const repair = await release("1.1.1", "2028-07-01")
      latest = { body: JSON.stringify(entryOf(repair, { fix: true, editions: ["agency"] })) }
      const refused = await call("app_resync", { appId: APP })
      expect(refused).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", error: expect.stringMatching(/another edition/) } })
      expect(appRegistry.getApp(APP)).toEqual(before)
      latest = { body: JSON.stringify(entryOf(repair, { fix: true })) }
      expect((await call("app_updates", {})).body.updates).toEqual([expect.objectContaining({ covered: false, coveredVersion: "1.1.1" })])
      expect((await call("app_resync", { appId: APP })).body).toMatchObject({ changed: true, version: "1.1.1", insteadOf: { version: "3.0.0" } })
    })
  })

  describe("once the update window is over", () => {
    it("a new installation gets the latest covered version, with the digest the publisher gives for it", async () => {
      const listed = await publishUncovered()
      const covered = await release("2.0.0")
      latest = { body: JSON.stringify(entryOf(covered)) }
      await licensed()
      const res = await install(listed)
      expect(res.isError, res.text).toBe(false)
      expect(res.body).toMatchObject({ version: "2.0.0", insteadOf: { version: "3.0.0" }, renewal: RENEWAL })
      expect(latestAsked).toEqual([`Bearer ${token}`])
      expect(downloads.map(d => d.path)).toEqual(["/reports-2.0.0.agentapp"])
      expect(elsewhere).toEqual([])
      expect(appRegistry.getApp(APP)).toMatchObject({ version: "2.0.0", license: { licenseId: "lic_0001" }, source: { sha256: covered.sha256, catalogId: { url: CATALOG } } })

      // From then on it is an installed app: it stays, and is told what is not covered.
      const before = appRegistry.getApp(APP)
      const said = (await call("app_updates", {})).body
      expect(said).toMatchObject({ updates: [{ appId: APP, to: { version: "3.0.0" }, covered: false, code: "entitlement-version-not-covered", renewal: RENEWAL }] })
      expect(said.updates[0]).not.toHaveProperty("coveredVersion")
      const resync = await call("app_resync", { appId: APP })
      expect(resync).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", renewal: RENEWAL } })
      expect(resync.body.error).toContain(`${HOME}/buy`)
      expect(resync.body.error).toContain("lic_0001")
      expect(await install(listed)).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", renewal: RENEWAL } })
      expect((await call("app_provision", { appId: APP })).body).toMatchObject({ action: "kept", refusal: { code: "entitlement-version-not-covered" } })
      // Asked by the installation, the list and the update; never to replace an installed app by other means.
      expect(latestAsked).toHaveLength(3)
      expect(downloads).toHaveLength(1)
      expect(appRegistry.getApp(APP)).toEqual(before)
    })

    /** Version `installed` in place with a data file; the listed 3.0.0 is not covered. */
    const installedThenUncovered = async (installed = "1.0.0") => {
      const v = await release(installed)
      publish(v)
      await licensed()
      expect((await install(v)).isError).toBe(false)
      const before = appRegistry.getApp(APP)
      const note = join(before?.dataDir as string, "note.txt")
      await mkdir(before?.dataDir as string, { recursive: true })
      await writeFile(note, "mine")
      await publishUncovered()
      downloads.length = 0
      return {
        before,
        dataStays: async () => expect(await readFile(note, "utf8")).toBe("mine"),
        untouched: async () => {
          expect(appRegistry.getApp(APP)).toEqual(before)
          expect(await readFile(join(before?.dir as string, ".agentproto", "APP.md"), "utf8")).toContain(`version: ${installed}`)
          expect(await readFile(note, "utf8")).toBe("mine")
          expect((await readdir(join(root, "state", "apps"))).filter(n => n.startsWith(".tmp"))).toEqual([])
        },
      }
    }

    it("an installed app is updated to the latest covered version when it is newer, and keeps its data", async () => {
      const { dataStays } = await installedThenUncovered()
      const covered = await release("1.5.0")
      latest = { body: JSON.stringify(entryOf(covered)) }
      expect((await call("app_updates", {})).body.updates).toEqual([expect.objectContaining({ appId: APP, to: expect.objectContaining({ version: "3.0.0" }), covered: false, coveredVersion: "1.5.0", renewal: RENEWAL })])
      expect(downloads).toEqual([])

      const res = await call("app_resync", { appId: APP })
      expect(res.body, res.text).toMatchObject({ changed: true, version: "1.5.0", to: covered.sha256, insteadOf: { version: "3.0.0" }, renewal: RENEWAL })
      expect(downloads.map(d => d.path)).toEqual(["/reports-1.5.0.agentapp"])
      expect(appRegistry.getApp(APP)).toMatchObject({ version: "1.5.0", license: { licenseId: "lic_0001" }, source: { sha256: covered.sha256, catalogId: { url: CATALOG } } })
      await dataStays()

      // Once there, nothing newer is covered.
      expect((await call("app_updates", {})).body.updates[0]).not.toHaveProperty("coveredVersion")
      expect(await call("app_resync", { appId: APP })).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", renewal: RENEWAL } })
      expect(downloads).toHaveLength(1)
    })

    it.each(["1.5.0", "1.4.9", "1.5.0-beta", "1.5", "latest"])("an installed 1.5.0 is never replaced by a covered %s", async version => {
      const { untouched } = await installedThenUncovered("1.5.0")
      const other = version === "1.5.0" ? { version, releasedAt: "2027-06-02", url: `${HOME}/other.agentapp`, sha256: "c".repeat(64), archiveSha256: "c".repeat(64) } : await release(version)
      latest = { body: JSON.stringify(entryOf(other)) }
      const [row] = (await call("app_updates", {})).body.updates
      expect(row).toMatchObject({ covered: false, renewal: RENEWAL })
      expect(row).not.toHaveProperty("coveredVersion")
      expect(await call("app_resync", { appId: APP })).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", renewal: RENEWAL } })
      expect(latestAsked).toHaveLength(2)
      expect(downloads).toEqual([])
      await untouched()
    })

    it.each([
      ["unavailable", { status: 503 }],
      ["unreadable", { body: "<html>" }],
      ["a redirect", { status: 302, location: "https://cdn.example/latest" }],
    ])("an address that fails (%s) breaks neither the list nor the installed app", async (_name, answer) => {
      const { untouched } = await installedThenUncovered()
      latest = answer
      const list = await call("app_updates", {})
      expect(list.isError).toBe(false)
      expect(list.body.updates).toEqual([expect.objectContaining({ appId: APP, covered: false, reason: expect.stringMatching(/cannot be used/), renewal: RENEWAL })])
      expect(await call("app_resync", { appId: APP })).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", renewal: RENEWAL } })
      expect([downloads, elsewhere]).toEqual([[], []])
      await untouched()
    })

    it("an update to the covered version that fails leaves the app and its data", async () => {
      const { untouched } = await installedThenUncovered()
      const covered = await release("1.5.0")
      const wrong = await release("1.6.0")
      for (const [answer, why] of [
        [{ ...covered, sha256: "b".repeat(64) }, /digest mismatch/],
        [{ ...covered, archiveSha256: "b".repeat(64) }, /It was not opened/],
        // The package is not the version announced.
        [{ ...wrong, version: "1.5.0" }, /announces/],
        [{ ...covered, url: `${HOME}/gone.agentapp` }, /404/],
      ] as const) {
        latest = { body: JSON.stringify(entryOf(answer)) }
        const res = await call("app_resync", { appId: APP })
        expect(res.isError).toBe(true)
        expect(res.text).toMatch(why)
        await untouched()
      }
    })

    it("the publisher is asked only when the listed version is not covered", async () => {
      const v1 = await release("1.0.0")
      publish(v1, [acme], { latestCoveredUrl: `${HOME}/latest-covered` })
      await licensed()
      await install(v1)
      publish(await release("2.0.0"), [acme], { latestCoveredUrl: `${HOME}/latest-covered` })
      expect((await call("app_updates", {})).body.updates).toEqual([expect.objectContaining({ covered: true })])
      expect((await call("app_resync", { appId: APP })).body).toMatchObject({ changed: true, version: "2.0.0" })
      expect(outputs.at(-1)).not.toMatch(/insteadOf|renewal/)
      expect(latestAsked).toEqual([])
    })

    it("app_provision does the same for an app that is not there; a plan pins the listed version, so it says no", async () => {
      await publishUncovered()
      latest = { body: JSON.stringify(entryOf(await release("2.0.0"))) }
      await licensed()
      expect((await call("app_install_plan", { appId: APP })).body).toMatchObject({ installable: false, problems: [{ refusalCode: "entitlement-version-not-covered", message: expect.stringMatching(/installing the app on its own/) }] })
      expect(latestAsked).toEqual([])
      expect(outputs.at(-1)).not.toContain("lic_0001")
      expect((await call("app_provision", { appId: APP })).body).toMatchObject({ action: "installed", offeredVersion: "2.0.0" })
    })

    it("an update it covers is said to be covered, a free app says nothing", async () => {
      const v1 = await release("1.0.0")
      publish(v1)
      await licensed()
      await install(v1)
      const v2 = await release("2.0.0")
      publish(v2)
      expect((await call("app_updates", {})).body.updates).toEqual([expect.objectContaining({ appId: APP, covered: true })])
      const { entitlement: _paid, ...free } = entryOf(v2)
      publish(v2, [acme], { entries: [free] })
      expect((await call("app_updates", {})).body.updates[0]).not.toHaveProperty("covered")
    })

    it.each([
      ["none is covered", () => ({ status: 404 }), /no version this entitlement covers/],
      ["the entitlement is refused", () => ({ status: 403 }), /did not accept the entitlement \(HTTP 403\)/],
      ["it is unavailable", () => ({ status: 503 }), /cannot be used \(HTTP 503\)/],
      ["a redirect to another host", () => ({ status: 302, location: "https://cdn.example/latest" }), /cannot be used \(HTTP 302\)/],
      ["a redirect within the origin", () => ({ status: 302, location: "/elsewhere" }), /cannot be used \(HTTP 302\)/],
      ["not JSON", () => ({ body: "<html>" }), /cannot be used/],
      ["too large", (e: object) => ({ body: JSON.stringify({ ...e, description: "x".repeat(300_000) }) }), /cannot be used/],
      ["another app", (e: object) => ({ body: JSON.stringify({ ...e, appId: "@acme/other" }) }), /cannot be used/],
      ["a free entry", (e: object) => ({ body: JSON.stringify({ ...e, entitlement: undefined }) }), /cannot be used/],
      ["two versions in one entry", (e: object) => ({ body: JSON.stringify({ ...e, version: "1.0.0" }) }), /cannot be used/],
      ["the listed version under another date", (e: any) => ({ body: JSON.stringify({ ...e, version: "3.0.0", source: { ...e.source, version: "3.0.0" } }) }), /cannot be used/],
      ["a version newer than the listed one", (e: any) => ({ body: JSON.stringify({ ...e, version: "4.0.0", source: { ...e.source, version: "4.0.0" } }) }), /cannot be used/],
      ["a version it does not cover", (e: object) => ({ body: JSON.stringify({ ...e, releasedAt: "2028-01-01" }) }), /if the license was renewed, record it again/],
    ] as const)("the publisher's answer is refused: %s", async (_name, answer, why) => {
      const listed = await publishUncovered()
      latest = answer(entryOf(await release("2.0.0")))
      await licensed()
      const res = await install(listed)
      expect(res).toMatchObject({ isError: true, body: { errorCode: "entitlement-version-not-covered", error: expect.stringMatching(why), renewal: RENEWAL } })
      expect(latestAsked).toHaveLength(1)
      expect([downloads, elsewhere, appRegistry.listApps()]).toEqual([[], [], []])
      expect(await store.readToken(APP)).toEqual({ status: "ok", token })
    })

    it.each(["https://cdn.example/latest", "https://apps.acme.example:8443/latest-covered", "https://api.apps.acme.example/latest-covered"])(
      "the entitlement is not sent to %s, which is not the origin of the catalog",
      async address => {
        const listed = await publishUncovered(address)
        await licensed()
        expect((await install(listed)).text).toMatch(/not on the origin of the catalog, so it was not asked/)
        expect([latestAsked, elsewhere, downloads]).toEqual([[], [], []])
      },
    )

    it("a package that does not match the digest given with the covered version is refused", async () => {
      const listed = await publishUncovered()
      latest = { body: JSON.stringify(entryOf({ ...(await release("2.0.0")), sha256: "b".repeat(64) })) }
      await licensed()
      expect((await install(listed)).text).toMatch(/digest mismatch/)
      expect(appRegistry.listApps()).toEqual([])
    })

    it("the package of the covered version, on another host, is asked for without the entitlement", async () => {
      const listed = await publishUncovered()
      latest = { body: JSON.stringify(entryOf({ ...(await release("2.0.0")), url: "https://cdn.example/reports.agentapp" })) }
      await licensed()
      expect((await install(listed)).isError).toBe(true)
      expect(elsewhere).toEqual([{ url: "https://cdn.example/reports.agentapp", authorization: null }])
    })
  })
})
