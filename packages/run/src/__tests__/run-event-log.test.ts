import { describe, it, expect, beforeEach, afterEach } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createRunEventLog, readRunEvents } from "../run-event-log.js"

describe("run event log: namespaced types (AIP-58 section 5)", () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "run-events-"))
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it("accepts a namespaced type and round-trips it through list() in seq order", () => {
    const log = createRunEventLog("r1", root)
    log.append({ type: "run.started" })
    const ev = log.append({ stepId: "s1", type: "acme:order-shipped", data: { orderId: "o-1" } })
    log.append({ type: "run.succeeded" })
    expect(ev.type).toBe("acme:order-shipped")
    const listed = log.list()
    expect(listed.map(e => e.type)).toEqual(["run.started", "acme:order-shipped", "run.succeeded"])
    expect(listed.map(e => e.seq)).toEqual([1, 2, 3])
    expect(listed[1]).toMatchObject({ stepId: "s1", data: { orderId: "o-1" } })
    expect(readRunEvents("r1", root, 1).map(e => e.type)).toEqual(["acme:order-shipped", "run.succeeded"])
  })

  it.each(["run:custom", "step:custom", "aip:custom", "agentproto:custom"])(
    "refuses the reserved namespace in %s",
    type => {
      const log = createRunEventLog("r2", root)
      expect(() => log.append({ type })).toThrow(/reserved/)
      expect(log.list()).toEqual([])
    },
  )

  it("refuses malformed and unknown closed-form types", () => {
    const log = createRunEventLog("r3", root)
    for (const type of ["run.exploded", "Acme:thing", "acme:", ":x", "acme:1x", "plain"]) {
      expect(() => log.append({ type })).toThrow()
    }
  })

  it("keeps seq monotonic across a reopen and tolerates unknown namespaced types on read", () => {
    createRunEventLog("r4", root).append({ type: "vendor-x:thing.done" })
    const again = createRunEventLog("r4", root)
    expect(again.append({ type: "run.started" }).seq).toBe(2)
    expect(again.list().map(e => e.type)).toEqual(["vendor-x:thing.done", "run.started"])
  })
})
