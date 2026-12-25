import { describe, expect, it, vi } from "vitest"
import { createCardWatcher, notifyAgentCreated, onAgentCreated, type CardWatchFn } from "../card-watch.js"

function harness(existing: Set<string>) {
  let now = 0
  const timers: Array<{ at: number; fn: () => void; id: number }> = []
  let seq = 0
  const clock = {
    setTimeout: (fn: () => void, ms: number) => {
      const id = ++seq
      timers.push({ at: now + ms, fn, id })
      return id
    },
    clearTimeout: (id: unknown) => {
      const i = timers.findIndex(t => t.id === id)
      if (i >= 0) timers.splice(i, 1)
    },
  }
  const advance = (ms: number) => {
    now += ms
    // Like a real clock: a timer cleared by an earlier callback of the same step does not run.
    for (const t of timers.filter(t => t.at <= now).sort((a, b) => a.at - b.at)) {
      const i = timers.indexOf(t)
      if (i < 0) continue
      timers.splice(i, 1)
      t.fn()
    }
  }
  const watches = new Map<string, { onChange: (filename?: string | null) => void; onError: (e: unknown) => void; closed: boolean }>()
  const watch: CardWatchFn = (path, onChange, onError) => {
    const w = { onChange, onError, closed: false }
    watches.set(path, w)
    return { close: () => void (w.closed = true) }
  }
  const reconcile = vi.fn(async () => undefined)
  const warn = vi.fn()
  const watcher = createCardWatcher({ workspace: "/ws", reconcile, watch, clock, exists: p => existing.has(p), warn })
  return { watcher, watches, advance, reconcile, warn }
}

describe("card watcher", () => {
  it("one change triggers one reconcile after the delay", () => {
    const h = harness(new Set(["/ws/.agents", "/ws/.agents/coach"]))
    h.watcher.sync(["/ws/.agents/coach/AGENT.md"])
    h.watches.get("/ws/.agents/coach")!.onChange("AGENT.md")
    h.advance(399)
    expect(h.reconcile).not.toHaveBeenCalled()
    h.advance(1)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it("ten close changes trigger one reconcile", () => {
    const h = harness(new Set(["/ws/.agents"]))
    h.watcher.sync([])
    for (let i = 0; i < 10; i++) {
      h.watches.get("/ws/.agents")!.onChange()
      h.advance(100)
    }
    h.advance(400)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it("a missing .agents folder raises no error", () => {
    const h = harness(new Set())
    expect(() => h.watcher.sync([])).not.toThrow()
    expect(h.watches.size).toBe(0)
  })

  it("a card added is watched after the next pass, a removed one is closed", () => {
    const h = harness(new Set(["/ws/.agents", "/ws/.agents/coach", "/ws/.agents/researcher"]))
    h.watcher.sync(["/ws/.agents/coach/AGENT.md"])
    expect(h.watches.has("/ws/.agents/researcher")).toBe(false)
    h.watcher.sync(["/ws/.agents/coach/AGENT.md", "/ws/.agents/researcher/AGENT.md"])
    expect(h.watches.get("/ws/.agents/researcher")!.closed).toBe(false)
    h.watcher.sync(["/ws/.agents/researcher/AGENT.md"])
    expect(h.watches.get("/ws/.agents/coach")!.closed).toBe(true)
  })

  it("close closes every watcher and cancels a pending reconcile", () => {
    const h = harness(new Set(["/ws/.agents", "/ws/.agents/coach"]))
    h.watcher.sync(["/ws/.agents/coach/AGENT.md"])
    h.watches.get("/ws/.agents")!.onChange()
    h.watcher.close()
    h.advance(1000)
    expect([...h.watches.values()].every(w => w.closed)).toBe(true)
    expect(h.reconcile).not.toHaveBeenCalled()
  })

  it("a watcher error does not throw and the watch is retried on the next pass", () => {
    const h = harness(new Set(["/ws/.agents"]))
    h.watcher.sync([])
    expect(() => h.watches.get("/ws/.agents")!.onError(new Error("boom"))).not.toThrow()
    expect(h.warn).toHaveBeenCalled()
    expect(h.watches.get("/ws/.agents")!.closed).toBe(true)
    h.watcher.sync([])
    expect(h.watches.get("/ws/.agents")!.closed).toBe(false)
  })

  it("a watch function that throws is reported, not raised", () => {
    const warn = vi.fn()
    const watcher = createCardWatcher({ workspace: "/ws", reconcile: async () => undefined, exists: () => true, warn, watch: () => { throw new Error("EMFILE") } })
    expect(() => watcher.sync([])).not.toThrow()
    expect(warn).toHaveBeenCalled()
  })

  it("create_agent's notification triggers a reconcile through the subscription", () => {
    const h = harness(new Set())
    const off = onAgentCreated("/ws", () => h.watcher.trigger())
    notifyAgentCreated("/ws")
    h.advance(400)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
    off()
    notifyAgentCreated("/ws")
    h.advance(400)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it("a notification for another workspace is ignored", () => {
    const listener = vi.fn()
    const off = onAgentCreated("/ws", listener)
    notifyAgentCreated("/other")
    expect(listener).not.toHaveBeenCalled()
    off()
  })

  it("unrelated file names trigger nothing", () => {
    const h = harness(new Set(["/ws/.agents/coach"]))
    h.watcher.sync(["/ws/.agents/coach/AGENT.md"])
    const w = h.watches.get("/ws/.agents/coach")!
    w.onChange("notes.md")
    w.onChange("log.txt")
    h.advance(5000)
    expect(h.reconcile).not.toHaveBeenCalled()
  })

  it("every top-level entry of .agents triggers", () => {
    const h = harness(new Set(["/ws/.agents"]))
    h.watcher.sync([])
    h.watches.get("/ws/.agents")!.onChange("newcard")
    h.advance(400)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it("continuous writes still trigger exactly one reconcile within the cap", () => {
    const h = harness(new Set(["/ws/.agents/coach"]))
    h.watcher.sync(["/ws/.agents/coach/AGENT.md"])
    const w = h.watches.get("/ws/.agents/coach")!
    for (let t = 0; t < 1500; t += 300) {
      w.onChange("AGENT.md")
      h.advance(300)
    }
    expect(h.reconcile).not.toHaveBeenCalled()
    h.advance(500)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it("after a burst fires, a quiet period adds nothing and a new write starts a new burst", () => {
    const h = harness(new Set(["/ws/.agents/coach"]))
    h.watcher.sync(["/ws/.agents/coach/AGENT.md"])
    const w = h.watches.get("/ws/.agents/coach")!
    w.onChange("AGENT.md")
    h.advance(400)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
    h.advance(5000)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
    w.onChange("AGENT.md")
    h.advance(399)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
    h.advance(1)
    expect(h.reconcile).toHaveBeenCalledTimes(2)
    h.advance(5000)
    expect(h.reconcile).toHaveBeenCalledTimes(2)
  })

  it("a cleared cap timer that the clock still runs does not reconcile again", () => {
    const pending: Array<() => void> = []
    const reconcile = vi.fn(async () => undefined)
    const clock = { setTimeout: (fn: () => void) => (pending.push(fn), pending.length), clearTimeout: () => undefined }
    const watcher = createCardWatcher({ workspace: "/ws", reconcile, clock, exists: () => false, warn: vi.fn() })
    watcher.trigger()
    for (const fn of pending.splice(0)) fn()
    expect(reconcile).toHaveBeenCalledTimes(1)
  })

  it("a routine file directly in .agents keeps every entry accepted", () => {
    const h = harness(new Set(["/ws/.agents"]))
    h.watcher.sync([], ["/ws/.agents/foo.md"])
    h.watches.get("/ws/.agents")!.onChange("newcard")
    h.advance(400)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })

  it("a routine file in a subfolder is watched through its parent folder, by name", () => {
    const h = harness(new Set(["/ws/.agents/coach", "/ws/.agents/coach/routines"]))
    h.watcher.sync(["/ws/.agents/coach/AGENT.md"], ["/ws/.agents/coach/routines/ROUTINE.md"])
    const w = h.watches.get("/ws/.agents/coach/routines")!
    w.onChange("other.txt")
    h.advance(1000)
    expect(h.reconcile).not.toHaveBeenCalled()
    w.onChange("ROUTINE.md")
    h.advance(400)
    expect(h.reconcile).toHaveBeenCalledTimes(1)
  })
})
