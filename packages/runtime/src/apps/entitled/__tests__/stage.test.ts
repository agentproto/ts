import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { packApp } from "@agentproto/app"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { DownloadRefusedError, downloadTo } from "../../remote-install.js"
import type { PublisherCatalog } from "../check.js"
import { stageEntitledApp } from "../stage.js"
import { createEntitlementStore, type EntitlementStore } from "../store.js"
import { APP, CATALOG, catalogOf, mint, paidEntry, signer } from "./fixtures.js"

const acme = signer("acme-1")
const token = mint(acme)
const HOME = "https://apps.acme.example"
const PACKAGE = `${HOME}/reports.agentapp`

/** One real server stands for every https origin: requests are sent to it with
 *  the origin they were meant for, so what is recorded is what left. */
describe("stageEntitledApp", () => {
  let root: string
  let appsDir: string
  let store: EntitlementStore
  let bundle: Buffer
  let sha256: string
  let server: Server
  let fetchImpl: typeof fetch
  let seen: { url: string; authorization: string | undefined }[]
  let routes: Record<string, { status: number; location?: string }>
  let fixtureDir: string

  beforeAll(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "entitled-app-"))
    const app = join(fixtureDir, "app")
    await mkdir(join(app, ".agentproto"), { recursive: true })
    await writeFile(join(app, ".agentproto", "APP.md"), `---\nschema: app/v1\nid: "${APP}"\nname: Reports\nversion: 2.0.0\ndescription: Reports.\n---\n`)
    const packed = await packApp({ appDir: app, out: join(fixtureDir, "reports.agentapp") })
    bundle = await readFile(packed.file)
    sha256 = packed.manifest.sha256
    server = createServer((req, res) => {
      const url = `${String(req.headers["x-test-origin"])}${req.url}`
      seen.push({ url, authorization: req.headers.authorization })
      const route = routes[url]
      if (route === undefined) res.writeHead(404).end()
      else if (route.location !== undefined) res.writeHead(route.status, { location: route.location }).end("moved")
      else res.writeHead(route.status).end(route.status === 200 ? bundle : "no")
    })
    await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
    const { port } = server.address() as AddressInfo
    fetchImpl = (async (input: URL, init: RequestInit) => {
      const headers = new Headers(init.headers)
      headers.set("x-test-origin", input.origin)
      return fetch(`http://127.0.0.1:${port}${input.pathname}${input.search}`, { ...init, headers })
    }) as typeof fetch
  })
  afterAll(async () => {
    server.closeAllConnections()
    await new Promise(done => server.close(done))
    await rm(fixtureDir, { recursive: true, force: true })
  })

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "entitled-stage-"))
    appsDir = join(root, "apps")
    store = createEntitlementStore(join(root, "entitlements"))
    await store.writePublisherKeys(CATALOG, [acme.key])
    await store.writeToken(APP, token)
    seen = []
    routes = { [PACKAGE]: { status: 200 } }
  })
  afterEach(() => rm(root, { recursive: true, force: true }))

  const listing = (url: string = PACKAGE, sha = sha256): PublisherCatalog =>
    catalogOf([acme], { entries: [paidEntry({ source: { kind: "agentapp", url, sha256: sha, version: "2.0.0" } })] })
  const stage = (catalog: PublisherCatalog = listing()) => stageEntitledApp({ appsDir, appId: APP, catalog }, { store, fetchImpl })
  const bearer = `Bearer ${token}`
  const sent = () => seen.map(s => [s.url, s.authorization === bearer ? "entitlement" : s.authorization])

  it("sends the entitlement to the origin of the catalog and stages the package", async () => {
    const result = await stage()
    if (!result.ok) throw new Error("refused")
    expect(sent()).toEqual([[PACKAGE, "entitlement"]])
    expect(existsSync(join(result.staged.tmpDir, ".agentproto", "APP.md"))).toBe(true)
    expect(result.staged.source).toMatchObject({ kind: "agentapp", sha256 })
    await result.staged.discard()
  })

  it.each([
    ["another host", "https://cdn.example"],
    ["another port", "https://apps.acme.example:8443"],
    ["a subdomain", "https://files.apps.acme.example"],
    ["the parent domain", "https://acme.example"],
  ])("sends nothing to %s, listed or redirected to", async (_name, origin) => {
    const target = `${origin}/pkg.agentapp`
    routes[target] = { status: 200 }
    expect((await stage(listing(target))).ok).toBe(true)
    expect(sent()).toEqual([[target, undefined]])

    seen = []
    routes[PACKAGE] = { status: 302, location: target }
    expect((await stage()).ok).toBe(true)
    expect(sent()).toEqual([
      [PACKAGE, "entitlement"],
      [target, undefined],
    ])
  })

  it("keeps the entitlement on a redirect within the origin", async () => {
    routes[PACKAGE] = { status: 307, location: "/v2/reports.agentapp" }
    routes[`${HOME}/v2/reports.agentapp`] = { status: 200 }
    expect((await stage()).ok).toBe(true)
    expect(sent().map(s => s[1])).toEqual(["entitlement", "entitlement"])
  })

  it("does not send it again when a redirect comes back to the origin", async () => {
    routes[PACKAGE] = { status: 302, location: "https://cdn.example/x" }
    routes["https://cdn.example/x"] = { status: 302, location: `${HOME}/back` }
    routes[`${HOME}/back`] = { status: 200 }
    expect((await stage()).ok).toBe(true)
    expect(sent().map(s => s[1])).toEqual(["entitlement", undefined, undefined])
  })

  it.each(["http://apps.acme.example/reports.agentapp", "file:///etc/hosts", "https://user:pass@apps.acme.example/x", "https://"])(
    "does not follow a redirect to %s",
    async location => {
      routes[PACKAGE] = { status: 302, location }
      await expect(stage()).rejects.toThrow(/only downloaded over https/)
      expect(seen).toHaveLength(1)
      expect(await readdir(appsDir)).toEqual([])
    },
  )

  it("gives up on a redirect loop", async () => {
    routes[PACKAGE] = { status: 302, location: PACKAGE }
    await expect(stage()).rejects.toThrow(/too many times/)
    expect(seen).toHaveLength(6)
  })

  it.each([`http://apps.acme.example/reports.agentapp`, "file:///tmp/reports.agentapp"])("requests nothing from %s", async url => {
    await expect(stage(listing(url))).rejects.toThrow(/not served over https/)
    expect(seen).toEqual([])
    expect(existsSync(appsDir)).toBe(false)
  })

  it("a refusal requests and writes nothing", async () => {
    await store.removeToken(APP)
    expect(await stage()).toMatchObject({ ok: false, refusal: { code: "entitlement-required" } })
    await store.writeToken(APP, mint(signer("acme-1")))
    expect(await stage()).toMatchObject({ ok: false, refusal: { code: "entitlement-invalid" } })
    await store.writeToken(APP, mint(acme, { updatesUntil: 1_800_000_000 }))
    expect(await stage()).toMatchObject({ ok: false, refusal: { code: "entitlement-version-not-covered" } })
    expect(seen).toEqual([])
    expect(existsSync(appsDir)).toBe(false)
  })

  it("a requirement this version does not know stops an installation and an update: nothing requested, nothing written", async () => {
    await store.writeToken(APP, mint(acme, { req: ["phase-of-the-moon"] }))
    const refused = { ok: false, refusal: { appId: APP, code: "entitlement-unsupported", reason: expect.stringMatching(/update agentproto/) } }
    expect(await stage()).toEqual(refused)
    expect(existsSync(appsDir)).toBe(false)

    // The update of an app installed with a usual entitlement: it stays as it is.
    await store.writeToken(APP, token)
    const first = await stage()
    if (!first.ok) throw new Error("refused")
    const installed = join(appsDir, first.staged.slug)
    await rename(first.staged.tmpDir, installed)
    const files = await readdir(appsDir, { recursive: true })
    const appMd = await readFile(join(installed, ".agentproto", "APP.md"), "utf8")
    await store.writeToken(APP, mint(acme, { req: ["phase-of-the-moon"] }))
    seen = []
    expect(await stage()).toEqual(refused)
    expect(seen).toEqual([])
    expect(await readdir(appsDir, { recursive: true })).toEqual(files)
    expect(await readFile(join(installed, ".agentproto", "APP.md"), "utf8")).toBe(appMd)
  })

  it("a package that is not the listed one is refused and leaves nothing", async () => {
    await expect(stage(listing(PACKAGE, "b".repeat(64)))).rejects.toThrow(/digest mismatch/)
    expect(await readdir(appsDir)).toEqual([])
  })

  it.each([401, 403] as const)("a %d is a typed error that names neither the token nor the redirect", async status => {
    routes[PACKAGE] = { status: 302, location: "https://cdn.example/x?signature=s3cret" }
    routes["https://cdn.example/x?signature=s3cret"] = { status }
    const err = await stage().catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DownloadRefusedError)
    expect(err).toMatchObject({ status, url: PACKAGE, message: `download of ${PACKAGE} failed: HTTP ${status}` })
    expect(await readdir(appsDir)).toEqual([])
  })

  it("a plain download gets the same typed error, and other failures the usual one", async () => {
    const answer = (status: number) => async () => new Response("no", { status })
    const dest = join(root, "x")
    await expect(downloadTo(PACKAGE, dest, answer(401))).rejects.toBeInstanceOf(DownloadRefusedError)
    const other = await downloadTo(PACKAGE, dest, answer(500)).catch((e: unknown) => e)
    expect(other).not.toBeInstanceOf(DownloadRefusedError)
    expect(other).toMatchObject({ message: `download of ${PACKAGE} failed: HTTP 500` })
  })
})
