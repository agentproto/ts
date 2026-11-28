import { describe, expect, it } from "vitest"
import {
  type HttpRequest,
  type HttpResponse,
  createCollector,
  defineConnector,
  memoryStore,
  readAll,
  recordSecrets,
} from "../index"
import { createApiTransport } from "../node"
import { fakeConnector, fakeHttp, page, recipeOf } from "./engine-helpers"

const KEY_A = "sentinel-key-AAAA-1111"
const KEY_B = "sentinel-key-BBBB-2222"

function keyed(id: string, secret: string, host: string) {
  return fakeConnector({ id, host, transports: ["api"], access: { level: "key", secret }, tasks: ["a"] })
}

describe("per-connector api transport", () => {
  it("gives each connector its own credential and none to a connector without a key", async () => {
    const seen: Array<{ host: string; auth?: string }> = []
    const http = fakeHttp()
    const original = http.request.bind(http)
    http.request = async (req: HttpRequest): Promise<HttpResponse> => {
      seen.push({ host: new URL(req.url).host, auth: Object.entries(req.headers ?? {}).find(([k]) => k.toLowerCase() === "authorization")?.[1] })
      return original(req)
    }
    for (const host of ["one.example.com", "two.example.com", "open.example.com"]) {
      http.respond.set(`https://${host}/a`, page({ posts: [{ id: host, url: `https://s.test/${host}`, text: `text ${host}`, views: 1 }] }))
    }
    const secrets = recordSecrets({ get: async (n) => ({ KEY_ONE: KEY_A, KEY_TWO: KEY_B })[n] })
    const collector = createCollector({
      store: memoryStore(),
      secrets,
      transports: {
        http,
        api: (c) => {
          if (c.access.level !== "key") throw new Error("a connector without a key must not get an api transport")
          return createApiTransport({ http, secrets, auth: { type: "bearer", secret: c.access.secret } })
        },
      },
      connectors: [keyed("one", "KEY_ONE", "one.example.com"), keyed("two", "KEY_TWO", "two.example.com"), fakeConnector({ id: "open", host: "open.example.com", tasks: ["a"] })],
    })
    const report = await collector.run(recipeOf(["one", "two", "open"]))
    expect(report.connectors.map((c) => c.status)).toEqual(["ok", "ok", "ok"])
    const auth = Object.fromEntries(seen.map((s) => [s.host, s.auth]))
    expect(auth["one.example.com"]).toBe(`Bearer ${KEY_A}`)
    expect(auth["two.example.com"]).toBe(`Bearer ${KEY_B}`)
    expect(auth["open.example.com"]).toBeUndefined()
  })
})

describe("redaction", () => {
  it("scrubs a resolved secret from events, task records, the report and the run error", async () => {
    const store = memoryStore()
    const secrets = recordSecrets({ get: async (n) => (n === "LEAKY" ? KEY_A : undefined) })
    const leaky = defineConnector({
      id: "leaky",
      version: "1",
      transports: ["http"],
      access: { level: "key", secret: "LEAKY" },
      plan: () => [{ id: "t", params: { note: `note with ${KEY_A}` } }],
      async fetch() {
        throw new Error(`upstream rejected key ${KEY_A} (encoded ${encodeURIComponent(KEY_A)})`)
      },
      parse: () => ({}),
    })
    const events: unknown[] = []
    const collector = createCollector({ store, secrets, transports: { http: fakeHttp() }, connectors: [leaky] })
    const report = await collector.run(recipeOf(["leaky"]), { onEvent: (e) => events.push(e) })
    const runId = report.runId
    const dump = JSON.stringify({
      events: events,
      stored: (await readAll(store.events(runId))).records,
      tasks: (await readAll(store.tasks(runId))).records,
      plan: await store.readPlan(runId),
      report: await store.readReport(runId),
      returned: report,
    })
    expect(dump).not.toContain(KEY_A)
    expect(dump).toContain("[redacted]")
  })

  it("scrubs the message of a run error", async () => {
    const secrets = recordSecrets({ get: async () => KEY_A })
    const store = memoryStore()
    const broken = Object.create(store, {})
    broken.appendTask = async () => {
      throw new Error(`disk full while holding ${KEY_A}`)
    }
    const c = createCollector({
      store: broken,
      secrets,
      transports: { http: fakeHttp() },
      connectors: [fakeConnector({ access: { level: "key", secret: "S" }, tasks: ["a"] })],
    })
    const err = await c.run(recipeOf(["fake"])).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect(String((err as Error).message)).not.toContain(KEY_A)
  })
})

describe("raw index task id", () => {
  it("records the task that fetched each raw", async () => {
    const store = memoryStore()
    const http = fakeHttp()
    http.respond.set("https://fake.example.com/a", page({ posts: [{ id: "a", url: "https://s.test/a", text: "t", views: 1 }] }))
    const report = await createCollector({ store, transports: { http }, connectors: [fakeConnector()] }).run(recipeOf(["fake"]), { connectorModules: ["/x/y.mjs"] })
    const raws = (await readAll(store.rawIndex())).records
    expect(raws[0]!.taskId).toBe("fake/a")
    expect((await store.getRun(report.runId))!.connectorModules).toEqual(["/x/y.mjs"])
  })
})

describe("abort grace period", () => {
  it("gives up on a connector that never settles, keeps its task started, and releases the lock", async () => {
    const store = memoryStore()
    const stuck = defineConnector({
      id: "stuck",
      version: "1",
      transports: ["http"],
      plan: () => [{ id: "s" }],
      fetch: () => new Promise(() => undefined),
      parse: () => ({}),
    })
    const ac = new AbortController()
    const collector = createCollector({ store, transports: { http: fakeHttp() }, connectors: [stuck], abortGraceMs: 50 })
    const run = collector.run(recipeOf(["stuck"]), { signal: ac.signal })
    setTimeout(() => ac.abort(), 20)
    const report = await run
    expect(report.connectors[0]!.status).not.toBe("ok")
    const tasks = (await readAll(store.tasks(report.runId))).records
    expect(tasks.at(-1)!.status).toBe("started")
    const lock = await store.acquireLock()
    await lock.release()
  })
})
