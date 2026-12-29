import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { DEFAULT_MESSAGES, MESSAGE_KEYS } from "../messages.js"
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
      return over.recover ? over.recover() : { ok: true, steps: [{ name: "pause", ok: true }, { name: "cold resume", ok: true }, { name: "startup script", ok: true }], pausedByUs: true }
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
  let messages: Parameters<typeof watchTick>[0]["messages"]
  const tick = () => {
    now += 60_000
    return watchTick({ sandboxId: "sbx1", driver, store, notifier, now: () => now, ...(messages ? { messages } : {}) })
  }
  return { tick, events, sent, store, advance: (ms: number) => (now += ms), useMessages: (m: NonNullable<typeof messages>) => void (messages = m) }
}
const bad: Probe = { at: 0, control: "ok", state: "running", health: false, reason: "health-failing", detail: "health command failing" }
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
    const t = setup({ probes: [bad] })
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

  it("a box that was missing and comes back healthy is announced back, as possibly older without a stamp (and the flag clears)", async () => {
    const t = setup({ probes: [{ at: 0, control: "ok", state: "missing" }, good] })
    await t.tick(); await t.tick(); await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["missing", "back-unsure"])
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

  // --- idle pause -----------------------------------------------------------------------------------------------
  const pausedProbe: Probe = { at: 0, control: "ok", state: "paused", reason: "paused", detail: "paused at the provider" }

  it("a long pause of a healthy box says nothing and never restarts it; its wake-up is just measured", async () => {
    const t = setup({ probes: [good, ...Array.from({ length: 30 }, () => pausedProbe), good, good] })
    for (let i = 0; i < 33; i++) await t.tick()
    expect(t.sent).toHaveLength(0)
    expect(t.events).not.toContain("recover")
    expect(t.store.load("sbx1").status).toBe("up")
  })

  it("a real failure after an idle pause is still announced and restarted", async () => {
    const t = setup({ probes: [good, pausedProbe, pausedProbe, pausedProbe, pausedProbe, bad, bad, bad, good] })
    for (let i = 0; i < 9; i++) await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["down", "back"])
    expect(t.events).toContain("recover")
  })

  it("a frozen box the provider paused is still restarted (cold resume without a pause of ours)", async () => {
    const t = setup({
      probes: [bad, bad, pausedProbe],
      recover: async () => ({ ok: true, steps: [{ name: "cold resume", ok: true }, { name: "startup script", ok: true }] }),
    })
    for (let i = 0; i < 3; i++) await t.tick()
    expect(t.events).toContain("recover")
    expect(t.sent[0]!.kind).toBe("down")
  })

  // --- what the restored disk lost ------------------------------------------------------------------------------
  const frozenThenBack = (over: { recover?: RecoveryReport; back: BackCheck; lastWriteAt?: number }) =>
    setup({
      probes: [{ ...good, lastWriteAt: over.lastWriteAt ?? Date.parse("2026-12-29T11:47:18Z") }, bad, bad, bad],
      ...(over.recover ? { recover: async () => over.recover! } : {}),
      back: over.back,
    })
  const run4 = async (t: ReturnType<typeof setup>) => {
    for (let i = 0; i < 4; i++) await t.tick()
    return t.sent.map(n => n.kind)
  }

  it("says plainly which period is lost when the resumed disk is older than the last known write", async () => {
    const t = frozenThenBack({ back: { health: true, history: true, lastWriteAt: Date.parse("2026-12-29T11:44:15Z") } })
    expect(await run4(t)).toEqual(["down", "back-lost"])
    expect(t.sent[1]!.message).toMatch(/older than the freeze/)
    expect(t.sent[1]!.message).toMatch(/between 2026-12-29 11:44Z and 2026-12-29 11:47Z is lost/)
    expect(t.sent[1]!.message).not.toMatch(/history is present/)
  })

  it("a stamp that matches the last known write is a clean back, even if the pause was not ours", async () => {
    const t = frozenThenBack({
      recover: { ok: true, steps: [{ name: "cold resume", ok: true }], pausedByUs: false },
      back: { health: true, history: true, lastWriteAt: Date.parse("2026-12-29T11:47:18Z") },
    })
    expect(await run4(t)).toEqual(["down", "back"])
  })

  it("without a stamp, a box we could not pause ourselves is NOT announced with a complete history", async () => {
    const t = setup({
      probes: [good, bad, bad, bad],
      recover: async () => ({ ok: true, steps: [{ name: "pause", ok: false, detail: "500" }, { name: "cold resume", ok: true }], pausedByUs: false }),
    })
    expect(await run4(t)).toEqual(["down", "back-unsure"])
    expect(t.sent[1]!.message).toMatch(/may be older than the freeze/)
    expect(t.sent[1]!.message).toMatch(/Check before relying on it/)
    expect(t.sent[1]!.message).not.toMatch(/history is present/)
  })

  it("without a stamp, a box the watchdog paused itself is a clean back", async () => {
    const t = setup({ probes: [good, bad, bad, bad] })
    expect(await run4(t)).toEqual(["down", "back"])
  })

  // --- a restart that changed nothing must not use up the cooldown ---------------------------------------------------
  const refused: () => Promise<RecoveryReport> = async () => ({ ok: false, steps: [{ name: "pause", ok: false, detail: "500: Error pausing sandbox" }] })

  it("a refused pause (nothing paused, nothing resumed) is retried on the next allowed tick, not 30 minutes later", async () => {
    let attempts = 0
    const t = setup({
      probes: [bad, bad, bad, bad, bad, bad, good],
      recover: async () => (++attempts < 3 ? refused() : { ok: true, steps: [{ name: "pause", ok: true }, { name: "cold resume", ok: true }], pausedByUs: true }),
    })
    for (let i = 0; i < 12; i++) await t.tick()
    expect(attempts).toBe(3)
    expect(t.sent.map(n => n.kind)).toEqual(["down", "restart-failed", "restart-failed", "back"])
    const failed = t.sent.filter(n => n.kind === "restart-failed")
    expect(failed[0]!.message).toMatch(/next attempt is not before/)
    const s = t.store.load("sbx1")
    expect(s.status).toBe("up")
    expect(s.retryNotBefore).toBeUndefined()
    expect(s.untouchedFailures).toBeUndefined()
  })

  it("the retry delay doubles (1, 2, 4, 8, 16 intervals) and never exceeds the cooldown", async () => {
    let tickNo = 0
    const at: number[] = []
    const t = setup({ probes: [bad], recover: async () => (at.push(tickNo), refused()) })
    for (let i = 0; i < 90; i++) {
      tickNo = i + 1
      await t.tick()
    }
    const gaps = at.slice(1).map((n, i) => n - at[i]!)
    expect(gaps.slice(0, 5)).toEqual([1, 2, 4, 8, 16])
    expect(Math.max(...gaps)).toBeLessThanOrEqual(30) // cooldown = 30 intervals of one minute
    expect(gaps.length).toBeGreaterThan(5)
    expect(t.store.load("sbx1").lastRestartAt).toBeUndefined() // nothing was touched: the cooldown is intact
  })

  it("a restart that did pause the box and then failed still uses the whole cooldown", async () => {
    const t = setup({
      probes: [bad],
      recover: async () => ({ ok: false, steps: [{ name: "pause", ok: true }, { name: "cold resume", ok: false, detail: "timed out" }] }),
      back: { health: false, history: false },
    })
    for (let i = 0; i < 20; i++) await t.tick()
    expect(t.events.filter(e => e === "recover")).toHaveLength(1)
    expect(t.store.load("sbx1").lastRestartAt).toBeDefined()
  })

  it("says once that the box is still down after 15 minutes, and clears the outage state when it is back", async () => {
    let n = 0
    const t = setup({
      probes: [...Array.from({ length: 32 }, () => bad), good],
      recover: async () => (++n < 6 ? refused() : { ok: true, steps: [{ name: "pause", ok: true }, { name: "cold resume", ok: true }], pausedByUs: true }),
    })
    for (let i = 0; i < 40; i++) await t.tick()
    expect(t.sent.filter(x => x.kind === "still-down")).toHaveLength(1)
    expect(t.sent.find(x => x.kind === "still-down")!.message).toMatch(/STILL down.*A human is needed/)
    expect(t.sent.map(x => x.kind).slice(-1)).toEqual(["back"])
    const s = t.store.load("sbx1")
    expect(s.status).toBe("up")
    expect(s.stillDownNotified).toBeUndefined()
    expect(s.retryNotBefore).toBeUndefined()
    expect(s.untouchedFailures).toBeUndefined()
  })

  it("a box that went missing and reappears unhealthy starts a NEW outage: clean backoff, its own still-down notice", async () => {
    const missingProbe: Probe = { at: 0, control: "ok", state: "missing" }
    const probes = [...Array.from({ length: 20 }, () => bad), missingProbe, ...Array.from({ length: 25 }, () => bad)]
    const t = setup({ probes, recover: refused })
    for (let i = 0; i < probes.length; i++) await t.tick()
    expect(t.sent.filter(x => x.kind === "still-down")).toHaveLength(2)
    expect(t.sent.map(x => x.kind)).toContain("missing")
    const afterMissing = t.sent.map(x => x.kind).indexOf("missing")
    expect(t.sent.slice(afterMissing).map(x => x.kind)).toContain("down")
  })

  // --- a box that comes back without a restart of ours (by itself, or restored by hand) -------------------------------
  const missingProbe: Probe = { at: 0, control: "ok", state: "missing" }
  const stamped = (ms: number): Probe => ({ ...good, lastWriteAt: ms })

  it("a restored box (reappeared after missing) whose disk is older than the last known write is a lost period, not a clean back", async () => {
    const t = setup({ probes: [stamped(Date.parse("2026-12-29T11:47:18Z")), missingProbe, stamped(Date.parse("2026-12-29T11:47:18Z"))], back: { health: true, history: true, lastWriteAt: Date.parse("2026-12-29T11:30:00Z") } })
    for (let i = 0; i < 3; i++) await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["missing", "back-lost"])
    expect(t.sent[1]!.message).not.toMatch(/history is present/)
  })

  it("a restored box without a stamp is announced as possibly older", async () => {
    const t = setup({ probes: [good, missingProbe, good] })
    for (let i = 0; i < 3; i++) await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["missing", "back-unsure"])
  })

  it("a box that recovered by itself, untouched, keeps its disk: a plain back", async () => {
    const t = setup({ probes: [good, bad, bad, bad, good], recover: async () => ({ ok: false, steps: [{ name: "pause", ok: false }] }) })
    for (let i = 0; i < 5; i++) await t.tick()
    expect(t.sent.map(n => n.kind)).toEqual(["down", "restart-failed", "back"])
  })

  // --- every text goes through the messages file ----------------------------------------------------------------
  it("every text of every notice comes from the messages file, including the lost-period one", async () => {
    const fr: Record<keyof typeof DEFAULT_MESSAGES, string> = {
      down: "La boite {sandbox} ne repond plus depuis {downSince} ({detail}). {action}",
      back: "La boite {sandbox} est revenue a {time} apres {downFor}. Sante et historique verifies. Fait : {steps}.",
      "back-lost": "La boite {sandbox} est revenue a {time} apres {downFor}, mais le disque est plus ancien que la panne : ce qui a ete ecrit entre {lostFrom} et {lostTo} est perdu. Fait : {steps}.",
      "back-unsure": "La boite {sandbox} est revenue a {time} apres {downFor}, mais le disque est peut-etre plus ancien : ce qui a ete ecrit apres {lostFrom} peut manquer. Verifier. Fait : {steps}.",
      "restart-failed": "Relance de {sandbox} ECHOUEE a {time}. Essaye : {steps}. Toujours en panne ; prochain essai pas avant {cooldownUntil}.",
      "still-down": "La boite {sandbox} est TOUJOURS en panne depuis {downSince} ({downFor}). Il faut un humain.",
      missing: "La boite {sandbox} n'existe plus chez l'hebergeur. Rien a relancer : la restaurer depuis un instantane.",
      "action-restart": "Je la relance.",
      "action-cooldown": "Pas de relance pour l'instant, prochain essai pas avant {cooldownUntil}.",
      "recovered-alone": "revenue seule ou a la main",
      "detail-paused": "en pause chez l'hebergeur",
      "detail-health-failing": "controle de sante en echec",
      "detail-no-answer": "la boite ne repond pas : {error}",
      "detail-state": "etat {state}, sante {health}",
      "health-ok": "bonne",
      "health-failing": "mauvaise",
      "health-unmeasured": "non mesuree",
      "verify-detail": "sante {health}, historique {history}{extra}",
      "history-present": "present",
      "history-missing": "absent",
      "history-failing": "controle d'historique en echec",
      "verify-failed": "verification impossible",
      "step-pause": "mise en pause",
      "step-cold-resume": "reprise a froid",
      "step-startup-script": "script de demarrage",
      "step-recover": "relance",
      "step-verify": "verification",
      "step-ok": "{name} : ok",
      "step-failed": "{name} : echec",
      "step-failed-detail": "{name} : echec ({detail})",
      "steps-none": "rien",
      "steps-separator": " ; ",
      "duration-seconds": "{n} secondes",
      "duration-minutes": "{n} minutes",
      "duration-hours": "{h} heures {m} minutes",
    }
    expect(Object.keys(fr).sort()).toEqual([...MESSAGE_KEYS].sort())
    const english = /\b(?:stopped|answering|Restarting|restarting|paused|provider|recovered|command|failing|failed|nothing|older|freeze|written|between|lost|Check|back|after|Done|history|present|missing|cold|resume|startup|health|Sandbox)\b/
    const scenarios: Array<ReturnType<typeof setup>> = [
      setup({ probes: [bad] }),
      frozenThenBack({ back: { health: true, history: true, lastWriteAt: Date.parse("2026-12-29T11:44:15Z") } }),
      setup({ probes: [good, bad, bad, bad], recover: async () => ({ ok: true, steps: [{ name: "pause", ok: false }, { name: "cold resume", ok: true }], pausedByUs: false }) }),
      setup({ probes: [bad], recover: async () => ({ ok: false, steps: [{ name: "pause", ok: true }, { name: "cold resume", ok: false }] }) }),
      setup({ probes: [bad], back: { health: true, history: false, historyFailing: true } }),
      setup({ probes: [{ at: 0, control: "ok", state: "missing" }] }),
      setup({ probes: [pausedProbe, pausedProbe, bad, bad, bad] }),
    ]
    const sent: string[] = []
    for (const sc of scenarios) {
      sc.useMessages(fr)
      for (let i = 0; i < 5; i++) await sc.tick()
      sent.push(...sc.sent.map(n => n.message))
    }
    expect(sent.length).toBeGreaterThanOrEqual(8)
    for (const m of sent) expect(m, m).not.toMatch(english)
    expect(sent.some(m => m.includes("controle de sante en echec"))).toBe(true)
    expect(sent.some(m => m.includes("peut manquer"))).toBe(true)
    expect(sent.some(m => m.includes("perdu"))).toBe(true)
  })
})
