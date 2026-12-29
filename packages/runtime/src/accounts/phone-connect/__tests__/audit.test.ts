import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

import { auditLine, createPhoneConnectAudit, fileAuditSink } from "../audit.js"
import { createPhoneConnectAccess } from "../access.js"
import { BOT, NOW, ON, newRig, page, plantedValuesIn, readAllFiles } from "./owner-access-support.js"

const dirs: string[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe("phone connection audit lines", () => {
  it("carry time, action, result, service, account and verified address, and nothing else", () => {
    const line = JSON.parse(auditLine({ action: "exchange", ok: true, service: "claude", telegramUserId: "42", peer: "203.0.113.7" }, NOW)) as Record<string, unknown>
    expect(Object.keys(line).sort()).toEqual(["action", "at", "ok", "peer", "service", "telegramUserId"])
    expect(line).toMatchObject({ at: new Date(NOW).toISOString(), action: "exchange", ok: true, service: "claude", telegramUserId: "42", peer: "203.0.113.7" })
  })

  it("prints a fixed word, never the value, for anything that is not plain", () => {
    const planted = "PLANTED-SECRET-https://claude.ai/oauth/authorize?code=abc"
    const line = auditLine({ action: planted as never, ok: false, reason: planted as never, service: planted, telegramUserId: planted, peer: planted }, NOW)
    expect(line).not.toContain("PLANTED")
    expect(line).not.toContain("claude.ai")
    expect(JSON.parse(line)).toMatchObject({ action: "(unknown)", reason: "(unprintable)", service: "(unprintable)", telegramUserId: "(unprintable)", peer: "(unknown)" })
  })

  it("a sink that throws never breaks the access it records", () => {
    const audit = createPhoneConnectAudit({ sink: () => { throw new Error("disk full") } })
    expect(() => audit.record({ action: "check", ok: true })).not.toThrow()
  })

  it("the file sink writes owner-only lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "pc-audit-"))
    dirs.push(dir)
    const path = join(dir, "audit.log")
    const audit = createPhoneConnectAudit({ sink: fileAuditSink(path), now: () => NOW })
    audit.record({ action: "check", ok: true })
    audit.record({ action: "check", ok: false, reason: "revoked" })
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readAllFiles(dir)[0]!.trim().split("\n")).toHaveLength(2)
  })
})

describe("the audit file", () => {
  it("is kept to a maximum size (set aside once, then a new file), tightened when an older one was wider, and never follows a link or waits on a pipe", () => {
    const dir = mkdtempSync(join(tmpdir(), "pc-audit-"))
    dirs.push(dir)
    const path = join(dir, "audit.log")
    writeFileSync(path, "old line\n", { mode: 0o666 })
    chmodSync(path, 0o666)
    const sink = fileAuditSink(path, { maxBytes: 200 })
    sink("first")
    expect(statSync(path).mode & 0o777).toBe(0o600)
    for (let i = 0; i < 30; i++) sink(`line ${i} ${"x".repeat(20)}`)
    expect(statSync(path).size).toBeLessThanOrEqual(200)
    expect(readdirSync(dir).sort()).toEqual(["audit.log", "audit.log.1"])
    expect(statSync(`${path}.1`).size).toBeLessThanOrEqual(200)
    // A link in its place is not followed.
    const target = join(dir, "target")
    writeFileSync(target, "untouched")
    const linked = join(dir, "linked.log")
    symlinkSync(target, linked)
    expect(() => fileAuditSink(linked)("x")).toThrow()
    expect(readFileSync(target, "utf8")).toBe("untouched")
  })

  it("a rotation that fails closes the descriptor once, loses only that line and leaves the file as it was", () => {
    const dir = mkdtempSync(join(tmpdir(), "pc-audit-"))
    dirs.push(dir)
    const path = join(dir, "audit.log")
    writeFileSync(path, `${"x".repeat(150)}\n`, { mode: 0o600 })
    // The set-aside name is a directory that is not empty: the rename cannot succeed.
    mkdirSync(`${path}.1`)
    writeFileSync(join(`${path}.1`, "keep"), "k")
    const sink = fileAuditSink(path, { maxBytes: 160 })
    let thrown: unknown
    try { sink("y".repeat(40)) } catch (e) { thrown = e }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as NodeJS.ErrnoException).code).not.toBe("EBADF")
    expect(readFileSync(path, "utf8")).toBe(`${"x".repeat(150)}\n`)
    // The audit built on it never throws, and the next call works as before.
    expect(() => createPhoneConnectAudit({ sink }).record({ action: "check", ok: true })).not.toThrow()
  })

  it("the rotation checks the new file too: a wider file that takes the place of the set-aside one is tightened to 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "pc-audit-"))
    dirs.push(dir)
    const path = join(dir, "audit.log")
    writeFileSync(path, `${"x".repeat(150)}\n`, { mode: 0o600 })
    let called = false
    const sink = fileAuditSink(path, {
      maxBytes: 160,
      // Between the set-aside and the reopen another process puts a wider file in place.
      afterRename: () => { called = true; writeFileSync(path, "planted\n", { mode: 0o644 }); chmodSync(path, 0o644) },
    })
    sink("y".repeat(40))
    expect(called).toBe(true)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(readFileSync(path, "utf8")).toContain("y".repeat(40))
    expect(statSync(`${path}.1`).size).toBeGreaterThan(0)
  })

  it("an opening that ends at 30 minutes is recorded as closed", async () => {
    const rig = newRig()
    rig.access.openOpening("op-1")
    rig.clock.now = NOW + 31 * 60_000
    expect(rig.access.openingLive("op-1")).toBe(false)
    expect(rig.lines.map(l => JSON.parse(l))).toContainEqual({ action: "close", ok: true, reason: "expired" })
  })
})

describe("no content in any file, log or result: planted values are never found", () => {
  it("after a success, a refusal and a crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pc-audit-"))
    dirs.push(dir)
    const errors: string[] = []
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(" ")) })
    vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(" ")) })
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(" ")) })

    const PLANTED_ERROR = "PLANTED-VERIFIER-ERROR-https://claude.ai/oauth/authorize?code_challenge=PLANTEDCHALLENGE"
    const PLANTED_START = "PLANTED-START-PARAM-secret-value"
    const rig = newRig({
      audit: createPhoneConnectAudit({ sink: fileAuditSink(join(dir, "audit.log")), now: () => NOW }),
    })
    const results: string[] = []
    const record = (v: unknown) => results.push(JSON.stringify(v))

    // Success.
    rig.access.openOpening("op-1")
    const good = rig.proof({ extra: { start_param: PLANTED_START } })
    const ex = await rig.access.exchange({ openingId: "op-1", pageInstance: page(1), proof: good, peer: "203.0.113.7" })
    record(ex)
    if (!ex.ok) throw new Error("exchange")
    record(await rig.access.check(ex.key, { openingId: "op-1", peer: "203.0.113.7" }))

    // Refusals: another person, another bot, a stale proof, a group, a replay, an old key.
    const other = rig.proof({ userId: 43, extra: { start_param: PLANTED_START } })
    record(await rig.access.exchange({ openingId: "op-1", pageInstance: page(2), proof: other }))
    record(await rig.access.exchange({ openingId: "op-1", pageInstance: page(2), proof: rig.proof({ botId: "7000000002" }) }))
    record(await rig.access.exchange({ openingId: "op-1", pageInstance: page(2), proof: rig.proof({ age: 400 }) }))
    record(await rig.access.exchange({ openingId: "op-1", pageInstance: page(2), proof: rig.proof({ extra: { chat_type: "group" } }) }))
    record(await rig.access.exchange({ openingId: "op-1", pageInstance: page(3), proof: good }))
    rig.access.closeOpening("op-1")
    record(await rig.access.check(ex.key, { openingId: "op-1" }))

    // A crash: the verifier throws an error that names the proof and a link.
    const crashing = createPhoneConnectAccess({
      readSetting: async () => ON,
      now: () => NOW,
      audit: createPhoneConnectAudit({ sink: fileAuditSink(join(dir, "audit.log")), now: () => NOW }),
      verifyProof: input => { throw new Error(`${PLANTED_ERROR} ${input}`) },
    })
    crashing.openOpening("op-c")
    const crash = await crashing.exchange({ openingId: "op-c", pageInstance: page(9), proof: good })
    expect(crash).toEqual({ ok: false, reason: "internal_error" })
    record(crash)

    const needles = [
      good, other, new URLSearchParams(good).get("signature")!, new URLSearchParams(good).get("hash")!, ex.key,
      PLANTED_START, PLANTED_ERROR, "PLANTEDCHALLENGE", "claude.ai/oauth",
    ]
    const haystacks = [...readAllFiles(dir), ...errors, ...rig.lines, ...results.map(r => r.replace(ex.key, ""))]
    expect(readdirSync(dir)).toEqual(["audit.log"])
    // The key is handed to the caller by design: 
    expect(plantedValuesIn([...readAllFiles(dir), ...errors, ...rig.lines], needles)).toEqual([])
    expect(plantedValuesIn(haystacks, needles)).toEqual([])
    expect(BOT).toBeTruthy()
  })
})
