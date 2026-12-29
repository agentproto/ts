import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { WatchStore } from "../store.js"
import { runWatch, watchTick } from "../watch.js"
import type { BackCheck, BoxDriver, Notice, Notifier, Probe, RecoveryReport } from "../types.js"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function setup(over: { probes: Probe[]; recover?: () => Promise<RecoveryReport>; back?: BackCheck; failNotify?: () => boolean }) {
  const dir = mkdtempSync(join(tmpdir(), "watch-"))
  dirs.push(dir)
  const store = new WatchStore(dir)
  const events: string[] = []
  const sent: Notice[] = []
  let i = 0
  const driver: BoxDriver = {
    async probe() {
      events.push("probe")
      return over.probes[Math.min(i++, over.probes.length - 1)]!
    },
    async recover() {
      events.push("recover")
      return over.recover ? over.recover() : { ok: true, steps: [{ name: "pause", ok: true }, { name: "cold resume", ok: true }, { name: "startup script", ok: true }] }
    },
    async verifyBack() {
      events.push("verify")
      return over.back ?? { health: true, history: true }
    },
  }
  const notifier: Notifier = {
    async send(n) {
      if (over.failNotify?.()) throw new Error("channel down")
      events.push(`notice:${n.kind}`)
      sent.push(n)
    },
  }
  let now = 10_000_000
  const tick = () => {
    now += 60_000
    return watchTick({ sandboxId: "sbx1", driver, store, notifier, now: () => now })
  }
  return { tick, events, sent, store, advance: (ms: number) => (now += ms) }
}
const bad: Probe = { at: 0, control: "ok", state: "running", health: false, detail: "health command failing" }
const good: Probe = { at: 0, control: "ok", state: "running", health: true }

describe("watchTick", () => {
  it("down is announced only after three bad measurements, BEFORE the restart; back only after health and history", async () => {
    const t = setup({ probes: [bad, bad, bad, good] })
    await t.tick()
    await t.tick()
    expect(t.sent).toHaveLength(0)
    expect(t.events).not.toContain("recover")
    await t.tick()
    const order = t.events.filter(e => e !== "probe")
    expect(order).toEqual(["notice:down", "recover", "verify", "notice:back"])
    expect(t.sent[0]!.message).toMatch(/stopped answering/)
    expect(t.sent[1]!.message).toMatch(/back at .* after .*pause ok, cold resume ok, startup script ok/)
    await t.tick() // healthy again: nothing more
    expect(t.sent).toHaveLength(2)
  })

  it("a failed restart is announced with what was tried, and the box stays down", async () => {
    const t = setup({
      probes: [bad],
      recover: async () => ({ ok: false, steps: [{ name: "pause", ok: true }, { name: "cold resume", ok: false, detail: "timed out" }] }),
    })
    await t.tick(); await t.tick(); await t.tick()
    const kinds = t.sent.map(n => n.kind)
    expect(kinds).toEqual(["down", "restart-failed"])
    expect(t.sent[1]!.message).toMatch(/FAILED.*pause ok, cold resume failed \(timed out\)/)
    expect(t.store.load("sbx1").status).toBe("down")
  })

  it("back is NOT announced when health is up but the history is missing: it is reported as a failure", async () => {
    const t = setup({ probes: [bad], back: { health: true, history: false } })
    await t.tick(); await t.tick(); await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["down", "restart-failed"])
    expect(t.sent[1]!.message).toMatch(/history missing/)
  })

  it("a recover that throws is still announced (never silence)", async () => {
    const t = setup({ probes: [bad], recover: async () => { throw new Error("api exploded") } })
    await t.tick(); await t.tick(); await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["down", "restart-failed"])
    expect(t.sent[1]!.message).toMatch(/api exploded/)
  })

  it("one restart per cooldown even if the box stays down", async () => {
    const t = setup({ probes: [bad], back: { health: false, history: false } })
    for (let i = 0; i < 8; i++) await t.tick()
    expect(t.events.filter(e => e === "recover")).toHaveLength(1)
    for (let i = 0; i < 31; i++) await t.tick() // the watcher keeps ticking once a minute
    expect(t.events.filter(e => e === "recover")).toHaveLength(2)
  })

  it("a down inside the cooldown window says it is NOT restarting (one coherent notice)", async () => {
    const u = setup({ probes: [good, good, bad, bad, bad] })
    await u.tick()
    await u.tick()
    u.store.save("sbx1", { ...u.store.load("sbx1"), lastRestartAt: 10_000_000 + 60_000 })
    for (let i = 0; i < 3; i++) await u.tick()
    const down = u.sent.find(n => n.kind === "down")!
    expect(down.message).toMatch(/Not restarting yet/)
    expect(down.message).not.toMatch(/Restarting it now/)
    expect(u.events).not.toContain("recover")
  })

  it("a failing state save never breaks the tick", async () => {
    const t = setup({ probes: [good] })
    const save = t.store.save.bind(t.store)
    let calls = 0
    t.store.save = ((...a: Parameters<typeof save>) => {
      if (++calls >= 2) throw new Error("disk full")
      return save(...a)
    }) as typeof t.store.save
    await expect(t.tick()).resolves.toBeDefined()
  })

  it("a hold marker keeps the watcher quiet (deliberate pause / restore / activation)", async () => {
    const t = setup({ probes: [{ at: 0, control: "ok", state: "paused" }] })
    t.store.setHold("sbx1", "activation", 10_000_000 + 60 * 60_000)
    for (let i = 0; i < 6; i++) await t.tick()
    expect(t.sent).toHaveLength(0)
    expect(t.events).not.toContain("recover")
  })

  it("an expired hold stops protecting the box", async () => {
    const t = setup({ probes: [{ at: 0, control: "ok", state: "paused" }] })
    t.store.setHold("sbx1", "restore", 10_000_000 + 30_000) // expires before the first tick
    for (let i = 0; i < 3; i++) await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["down", "back"])
  })

  it("no network on this host is not a box failure", async () => {
    const t = setup({ probes: [{ at: 0, control: "unreachable", detail: "fetch failed" }] })
    for (let i = 0; i < 10; i++) await t.tick()
    expect(t.sent).toHaveLength(0)
    expect(t.events).not.toContain("recover")
  })

  it("a notifier outage never loses a notice: it is retried next tick, in order", async () => {
    let failing = true
    const t = setup({ probes: [bad, bad, bad, good], failNotify: () => failing })
    await t.tick(); await t.tick(); await t.tick()
    expect(t.sent).toHaveLength(0)
    expect(t.store.load("sbx1").outbox.map(n => n.kind)).toEqual(["down", "back"])
    failing = false
    await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["down", "back"])
    expect(t.store.load("sbx1").outbox).toHaveLength(0)
  })

  it("a missing box is announced once", async () => {
    const t = setup({ probes: [{ at: 0, control: "ok", state: "missing" }] })
    for (let i = 0; i < 4; i++) await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["missing"])
  })

  it("a box that was missing and comes back healthy is announced back (and the flag clears)", async () => {
    const t = setup({ probes: [{ at: 0, control: "ok", state: "missing" }, good] })
    await t.tick(); await t.tick(); await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["missing", "back"])
    expect(t.store.load("sbx1").wasMissing).toBeUndefined()
  })

  it.each(["stop", "abort"])("%s during a tick ends the loop after the tick", async method => {
    const dir = mkdtempSync(join(tmpdir(), "watch-"))
    dirs.push(dir)
    const driver: BoxDriver = {
      probe: () => new Promise(res => setTimeout(() => res({ at: 0, control: "ok", state: "running", health: true }), 60)),
      recover: async () => ({ ok: true, steps: [] }),
      verifyBack: async () => ({ health: true, history: true }),
    }
    const ac = new AbortController()
    const loop = runWatch({
      sandboxId: "sbx1", driver, store: new WatchStore(dir), notifier: { send: async () => {} }, cfg: { intervalMs: 3_600_000 },
    }, { signal: ac.signal })
    if (method === "abort") ac.abort()
    else loop.stop()
    const started = Date.now()
    await loop.done
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})
