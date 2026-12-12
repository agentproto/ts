import { describe, expect, it } from "vitest"
import { locationAllows } from "../core"
import { LocalDriver, localTarget, type LaunchedServer, type Launcher, type LocalServeSpec } from "../local-driver"
import { hourlyEur } from "../target"

class FakeServer implements LaunchedServer {
  alive = true
  ready = true
  stops = 0
  constructor(readonly baseUrl: string) {}
  isReady = async () => this.ready
  isAlive = () => this.alive
  stop = async () => {
    this.alive = false
    this.stops++
  }
}
class FakeLauncher implements Launcher {
  started: LocalServeSpec[] = []
  servers: FakeServer[] = []
  ready = true
  start = async (spec: LocalServeSpec) => {
    this.started.push(spec)
    const s = new FakeServer(`http://127.0.0.1:${spec.port}`)
    s.ready = this.ready
    this.servers.push(s)
    return s
  }
}

const spec: LocalServeSpec = { engine: "llama-server", modelPath: "/m/a.gguf", port: 8081 }
const tgt = localTarget({ id: "loc", engine: "llama-server" })

function setup(idleSeconds = 60) {
  let t = 0
  const launcher = new FakeLauncher()
  const calls: string[] = []
  const driver = new LocalDriver({
    launcher,
    specs: { loc: spec },
    nowMs: () => t,
    idleSeconds,
    http: async (base) => {
      calls.push(base)
      return { status: 200, headers: {}, body: { ok: true } }
    },
  })
  return { driver, launcher, calls, advance: (s: number) => (t += s * 1000) }
}

describe("localTarget", () => {
  it("is free, on-device and local", () => {
    expect(tgt.kind).toBe("local")
    expect(hourlyEur(tgt)).toBe(0)
    expect(tgt.jurisdiction).toBe("device")
    expect(tgt.acceptedFormats).toEqual(["gguf"])
    expect(localTarget({ id: "m", engine: "mlx" }).acceptedFormats).toEqual(["mlx"])
  })
  it("satisfies every data location", () => {
    expect(locationAllows("france", "device")).toBe(true)
    expect(locationAllows("eu", "device")).toBe(true)
  })
})

describe("LocalDriver", () => {
  it("starts on wake ping and reports ready", async () => {
    const { driver, launcher } = setup()
    expect((await driver.state(tgt)).phase).toBe("standby")
    await driver.wakePing(tgt)
    await driver.wakePing(tgt)
    expect(launcher.started).toEqual([spec])
    expect((await driver.state(tgt)).phase).toBe("ready")
  })
  it("shares one launch between concurrent pings", async () => {
    const { driver, launcher } = setup()
    await Promise.all([driver.wakePing(tgt), driver.wakePing(tgt)])
    expect(launcher.started).toHaveLength(1)
  })
  it("reports starting until the engine answers", async () => {
    const { driver, launcher } = setup()
    launcher.ready = false
    await driver.wakePing(tgt)
    expect((await driver.state(tgt)).phase).toBe("starting")
  })
  it("answers wake_in_progress when not running, then serves", async () => {
    const { driver, calls } = setup()
    await expect(driver.invoke(tgt, { alias: "a", requestId: "r", body: {} })).rejects.toMatchObject({
      code: "wake_in_progress",
    })
    await Promise.resolve()
    const res = await driver.invoke(tgt, { alias: "a", requestId: "r", body: {} })
    expect(res.status).toBe(200)
    expect(calls).toEqual(["http://127.0.0.1:8081"])
  })
  it("scale 0 and stop shut the server down", async () => {
    const { driver, launcher } = setup()
    await driver.scale(tgt, 1)
    await driver.scale(tgt, 0)
    expect(launcher.servers[0]!.stops).toBe(1)
    expect((await driver.state(tgt)).phase).toBe("standby")
  })
  it("stops an idle server and keeps a busy one", async () => {
    const { driver, launcher, advance } = setup(60)
    await driver.wakePing(tgt)
    advance(50)
    await driver.invoke(tgt, { alias: "a", requestId: "r", body: {} })
    advance(50)
    expect(await driver.sweepIdle()).toEqual([])
    advance(20)
    expect(await driver.sweepIdle()).toEqual(["loc"])
    expect(launcher.servers[0]!.stops).toBe(1)
  })
  it("reports failed when the process dies, and restarts on next ping", async () => {
    const { driver, launcher } = setup()
    await driver.wakePing(tgt)
    launcher.servers[0]!.alive = false
    expect((await driver.state(tgt)).phase).toBe("failed")
    await driver.wakePing(tgt)
    expect(launcher.started).toHaveLength(2)
  })
  it("refuses a target without a serve spec", async () => {
    const { driver } = setup()
    await expect(driver.wakePing({ ...tgt, id: "other" })).rejects.toMatchObject({ code: "provider_unavailable" })
  })
})
