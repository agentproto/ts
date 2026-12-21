import { afterEach, describe, expect, it } from "vitest"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DELIVERY_LEDGER_FILE, DELIVERY_LEDGER_MAX_BYTES, appendLedgerLine } from "../ledger-writer.js"
import type { LedgerLine } from "../ledger.js"

const line: LedgerLine = {
  ts: "2026-11-03T00:00:00.000Z",
  producer: "sentinel",
  subscriptionId: "sen_1",
  target: { kind: "session", id: "sess_1" },
  eventId: "evt_1",
  type: "fake.widget.created",
  subject: "fake:widget-1",
  eventTs: "2026-11-03T00:00:00.000Z",
  repeatKey: "fake:widget-1|",
  level: 2,
  cap: 3,
  rule: "default",
  applied: false,
  outcome: "delivered",
  messageId: "msg_1",
}

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe("appendLedgerLine", () => {
  it("appends exactly one JSON line and creates the parent directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "delivery-ledger-"))
    dirs.push(dir)
    const path = join(dir, "nested", DELIVERY_LEDGER_FILE)
    appendLedgerLine(path, line)
    const raw = readFileSync(path, "utf8")
    expect(raw.endsWith("\n")).toBe(true)
    const lines = raw.trim().split("\n")
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toEqual(line)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it("rotates the live file to .1 at the size limit and keeps one generation", () => {
    const dir = mkdtempSync(join(tmpdir(), "delivery-ledger-"))
    dirs.push(dir)
    const path = join(dir, DELIVERY_LEDGER_FILE)
    const probe = JSON.stringify({ ...line, eventId: "evt_0" }).length + 1
    const maxBytes = probe * 3 + 10
    const total = 6
    for (let i = 0; i < total; i++) {
      appendLedgerLine(path, { ...line, eventId: `evt_${i}` }, { maxBytes })
    }
    expect(existsSync(`${path}.1`)).toBe(true)
    expect(existsSync(`${path}.2`)).toBe(false)
    const liveRaw = readFileSync(path, "utf8")
    const rotatedRaw = readFileSync(`${path}.1`, "utf8")
    expect(statSync(path).size).toBeLessThanOrEqual(maxBytes)
    const live = liveRaw.trim().split("\n").map((l) => JSON.parse(l) as LedgerLine)
    const rotated = rotatedRaw.trim().split("\n").map((l) => JSON.parse(l) as LedgerLine)
    const all = [...rotated, ...live]
    expect(all).toHaveLength(total)
    expect(all.map((l) => l.eventId)).toEqual(["evt_0", "evt_1", "evt_2", "evt_3", "evt_4", "evt_5"])
    expect(rotated.length).toBeGreaterThan(0)
    expect(live.length).toBeGreaterThan(0)
    // every written line is valid JSON (already parsed) and mode stays restricted
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it("writes a single line larger than the limit instead of looping", () => {
    const dir = mkdtempSync(join(tmpdir(), "delivery-ledger-"))
    dirs.push(dir)
    const path = join(dir, DELIVERY_LEDGER_FILE)
    const huge: LedgerLine = { ...line, eventId: "evt_huge", subject: "x".repeat(500) }
    appendLedgerLine(path, huge, { maxBytes: 50 })
    const raw = readFileSync(path, "utf8")
    const parsed = JSON.parse(raw.trim()) as LedgerLine
    expect(parsed.eventId).toBe("evt_huge")
    expect(existsSync(`${path}.1`)).toBe(false)
  })

  it("never throws on an unwritable path", () => {
    expect(() => appendLedgerLine("\u0000not-a-path", line)).not.toThrow()
  })

  it("exports the default size limit", () => {
    expect(DELIVERY_LEDGER_MAX_BYTES).toBe(16 * 1024 * 1024)
  })
})

describe("root entry", () => {
  it("does not import node:fs; the writer lives on its own subpath", () => {
    const source = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8")
    expect(source).not.toContain("node:fs")
  })
})
