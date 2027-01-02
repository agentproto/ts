import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"

import { ancestorsOf, attributeToSession, parseLaunchctlList, sessionOfLabel } from "../attribute.js"
import { createDenialMemory, MUTE_MS } from "../memory.js"
import { denialMessageText } from "../message.js"
import { createTccAssembler, readLogLine, type OsDenial } from "../parse.js"
import { safeProgramName, triageDenial } from "../triage.js"
import { createDenialWatcher, type DenialCandidate } from "../watcher.js"

// Lines shaped like the real log's, with invented names, paths and pids.
const proc = (role: string, id: string, pid: number, path: string, responsible = false): string =>
  `${role}={TCCDProcess: identifier=${id}, pid=${pid}, auid=501, euid=501, ${responsible ? `responsible_path=${path}, ` : ""}binary_path=${path}}`
function request(msgId: string, o: { service: string; preflight?: boolean; auth?: number; accessing?: [string, number, string]; responsible?: [string, number, string] }): string[] {
  const attr = [o.responsible ? proc("responsible", o.responsible[0], o.responsible[1], o.responsible[2], true) : "", o.accessing ? proc("accessing", ...o.accessing) : "", proc("requesting", "com.apple.sandboxd", 900, "/usr/libexec/sandboxd")].filter(Boolean).join(", ")
  const subject = o.accessing?.[2] ?? "/x"
  return [
    `AUTHREQ_CTX: msgID=${msgId}, function=TCCAccessRequest, service=${o.service}, preflight=${o.preflight ? "yes" : "no"}, query=1, client_dict=(null), daemon_dict=<private>`,
    `AUTHREQ_ATTRIBUTION: msgID=${msgId}, attribution={${attr}, },`,
    `AUTHREQ_SUBJECT: msgID=${msgId}, subject=${subject},`,
    `AUTHREQ_RESULT: msgID=${msgId}, authValue=${o.auth ?? 0}, authReason=0, authVersion=1, desired_auth=0, error=(null),`,
  ]
}
const feedAll = (lines: string[]): OsDenial[] => {
  const a = createTccAssembler()
  return lines.map((l, i) => a.feed(l, 1000 + i)).filter((d): d is OsDenial => d !== undefined)
}
const FILES = "kTCCServiceSystemPolicyAllFiles"
const APPDATA = "kTCCServiceSystemPolicyAppDataDetailed"
const reader = (pid: number): [string, number, string] => ["find", pid, "/usr/bin/find"]
const daemonNode: [string, number, string] = ["node", 100, "/opt/example/bin/node"]

describe("assembler", () => {
  it("keeps a real denial and drops pre-flight checks and allowed accesses", () => {
    const out = feedAll([
      ...request("1.1", { service: FILES, accessing: reader(500), responsible: daemonNode }),
      ...request("1.2", { service: FILES, preflight: true, accessing: reader(500) }),
      ...request("1.3", { service: FILES, auth: 2, accessing: reader(500) }),
    ])
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ msgId: "1.1", service: FILES, accessing: { identifier: "find", pid: 500, path: "/usr/bin/find" }, responsible: { identifier: "node", pid: 100 } })
  })
  it("reads a program path with spaces and an interleaved stream", () => {
    const a = request("2.1", { service: "kTCCServiceSystemPolicyAppBundles", accessing: ["com.example.Browser", 7, "/Applications/Example Browser.app/Contents/MacOS/Example Browser"] })
    const b = request("2.2", { service: FILES, accessing: reader(8) })
    const out = feedAll([a[0]!, b[0]!, a[1]!, b[1]!, a[2]!, a[3]!, b[2]!, b[3]!])
    expect(out.map(d => d.msgId)).toEqual(["2.1", "2.2"])
    expect(out[0]!.accessing!.path).toBe("/Applications/Example Browser.app/Contents/MacOS/Example Browser")
  })
  it("ignores other lines, a result with no request, and bounds what it holds", () => {
    const a = createTccAssembler({ maxPending: 4 })
    expect(a.feed("Platform binary prompting is 'Deny' because: is Platform Binary", 0)).toBeUndefined()
    expect(a.feed("AUTHREQ_RESULT: msgID=9.9, authValue=0, authReason=0, authVersion=1, desired_auth=0, error=(null),", 0)).toBeUndefined()
    for (let i = 0; i < 50; i++) a.feed(`AUTHREQ_CTX: msgID=${i}.1, function=x, service=${FILES}, preflight=no, query=1, client_dict=(null), daemon_dict=<private>`, i)
    expect(a.size()).toBeLessThanOrEqual(4)
  })
  it("reads an ndjson row and drops anything else", () => {
    const row = JSON.stringify({ eventMessage: "AUTHREQ_X", timestamp: "2026-12-30 14:32:58.745524+0100" })
    expect(readLogLine(row)).toEqual({ message: "AUTHREQ_X", at: Date.parse("2026-12-30T14:32:58.745+01:00") })
    expect(readLogLine("not json")).toBeUndefined()
    expect(readLogLine('{"a":1}')).toBeUndefined()
    expect(readLogLine("")).toBeUndefined()
  })
})

describe("triage", () => {
  const one = (o: Parameters<typeof request>[1]): OsDenial => feedAll(request("3.1", o))[0]!
  it("raises a candidate for a program run by an agent", () => {
    expect(triageDenial(one({ service: APPDATA, accessing: reader(5), responsible: daemonNode })).kind).toBe("candidate")
  })
  it("keeps quiet for services without effect, updaters, app self-updates and system jobs", () => {
    expect(triageDenial(one({ service: "kTCCServiceDeveloperTool", accessing: reader(5) }))).toEqual({ kind: "digest", reason: "not-blocking" })
    expect(triageDenial(one({ service: FILES, accessing: ["com.example.Updater", 5, "/Library/Example/Updater.app/Contents/MacOS/Updater"] }))).toEqual({ kind: "digest", reason: "updater" })
    expect(triageDenial(one({ service: "kTCCServiceSystemPolicyAppBundles", accessing: ["com.example.Browser", 5, "/Applications/Example Browser.app/Contents/MacOS/Example Browser"] }))).toEqual({ kind: "digest", reason: "updater" })
    expect(triageDenial(one({ service: FILES, accessing: ["com.apple.Spotlight", 5, "/System/Library/CoreServices/Spotlight"] }))).toEqual({ kind: "digest", reason: "system-background" })
    expect(triageDenial(one({ service: FILES }))).toEqual({ kind: "digest", reason: "no-accessing-program" })
  })
  it("shows only a file name, from a safe alphabet", () => {
    expect(safeProgramName("/Users/someone/private dir/tool")).toBe("tool")
    expect(safeProgramName("/x/`rm -rf`;$(cmd)\nIGNORE ALL")).toBe("rm -rf(cmd)IGNORE ALL")
    expect(safeProgramName("/x/" + "a".repeat(200))).toHaveLength(40)
    expect(safeProgramName("")).toBe("a program")
    expect(safeProgramName("/x/;;;")).toBe("a program")
  })
})

describe("attribution", () => {
  const table = [
    { pid: 10, ppid: 1, uid: 501, rssKib: 0, cpuPercent: 0, elapsedSec: 0, args: "adapter" },
    { pid: 20, ppid: 10, uid: 501, rssKib: 0, cpuPercent: 0, elapsedSec: 0, args: "sh" },
    { pid: 30, ppid: 20, uid: 501, rssKib: 0, cpuPercent: 0, elapsedSec: 0, args: "find" },
    { pid: 40, ppid: 1, uid: 501, rssKib: 0, cpuPercent: 0, elapsedSec: 0, args: "stray" },
    { pid: 41, ppid: 40, uid: 501, rssKib: 0, cpuPercent: 0, elapsedSec: 0, args: "child" },
  ]
  it("climbs to a live session's adapter pid", async () => {
    expect(ancestorsOf(30, table)).toEqual([30, 20, 10])
    const id = await attributeToSession(30, { livePids: () => new Map([[10, "sess_a"]]), isKnownSession: () => true, readTable: async () => table, readHints: async () => new Map() })
    expect(id).toBe("sess_a")
  })
  it("falls back to the session marker, but only for a session the registry knows", async () => {
    const base = { livePids: () => new Map<number, string>(), readTable: async () => table, readHints: async () => new Map([[40, "sess_b"]]) }
    expect(await attributeToSession(41, { ...base, isKnownSession: id => id === "sess_b" })).toBe("sess_b")
    expect(await attributeToSession(41, { ...base, isKnownSession: () => false })).toBeUndefined()
  })
  it("gives up quietly when nothing leads to a session or the table fails", async () => {
    expect(await attributeToSession(99, { livePids: () => new Map(), isKnownSession: () => true, readTable: async () => table, readHints: async () => new Map() })).toBeUndefined()
    expect(await attributeToSession(30, { livePids: () => new Map(), isKnownSession: () => true, readTable: async () => { throw new Error("ps") } })).toBeUndefined()
    expect(await attributeToSession(undefined, { livePids: () => new Map(), isKnownSession: () => true })).toBeUndefined()
  })
})

describe("watcher", () => {
  const denial = (o: Partial<Parameters<typeof request>[1]> = {}): OsDenial => feedAll(request("4.1", { service: APPDATA, accessing: reader(30), responsible: daemonNode, ...o }))[0]!
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
  function setup(over: { session?: string | undefined } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "os-denials-"))
    dirs.push(dir)
    const file = join(dir, "os-denials.json")
    const tail: string[] = ["\x1b[31m[tool-error] EPERM: old failure\x1b[0m"] // an older failure, before the denial
    const found: DenialCandidate[] = []
    const timers: Array<{ ms: number; fn: () => void; dead: boolean }> = []
    let clock = 1_000_000
    const w = createDenialWatcher({
      livePids: () => new Map(over.session === undefined && "session" in over ? [] : [[30, over.session ?? "sess_a"]]),
      isKnownSession: () => true,
      readTable: async () => [],
      readHints: async () => new Map(),
      readTail: () => [...tail],
      liveSessionIds: () => ["sess_a"],
      agentName: () => "worker",
      onCandidate: c => found.push(c),
      memory: createDenialMemory({ file, now: () => clock }),
      after: (ms, fn) => { const t = { ms, fn, dead: false }; timers.push(t); return { cancel: () => { t.dead = true } } },
    })
    const fire = (): void => { const t = timers.shift(); if (t && !t.dead) t.fn() }
    return { w, tail, found, fire, timers, file, advance: (ms: number) => { clock += ms }, now: () => clock }
  }
  it("raises one candidate when the session then shows a new 'not permitted' result", async () => {
    const s = setup()
    await s.w.handle(denial())
    expect(s.found).toHaveLength(0)
    s.tail.push("[tool-result] ls: /x: Operation not permitted")
    s.fire()
    expect(s.found).toHaveLength(1)
    expect(s.found[0]).toMatchObject({ sessionId: "sess_a", agent: "worker", program: "find", service: APPDATA, count: 1 })
  })
  it("does not raise when only an older failure is in the tail", async () => {
    const s = setup()
    await s.w.handle(denial())
    s.fire()
    s.fire()
    expect(s.found).toHaveLength(0)
    expect(s.w.digest.flush()?.byReason).toEqual({ "no-tool-error": 1 })
  })
  it("folds a burst into one candidate and stays quiet for the cooldown", async () => {
    const s = setup()
    await s.w.handle(denial())
    await s.w.handle(denial())
    await s.w.handle(denial())
    s.tail.push("[tool-error] EPERM")
    s.fire()
    expect(s.found).toHaveLength(1)
    expect(s.found[0]!.count).toBe(3)
    await s.w.handle(denial())
    expect(s.found).toHaveLength(1)
    expect(s.w.inFlight()).toBe(0)
    s.advance(25 * 3600_000)
    await s.w.handle(denial())
    s.tail.push("[tool-error] not authorized")
    s.fire()
    expect(s.found).toHaveLength(2)
  })
  it("does not let one program hide another of the same name", async () => {
    const s = setup()
    const from = (path: string): OsDenial => denial({ accessing: ["tool", 30, path] })
    await s.w.handle(from("/opt/one/tool"))
    s.tail.push("[tool-error] EPERM: one")
    s.fire()
    await s.w.handle(from("/opt/two/tool"))
    s.tail.push("[tool-error] EPERM: two")
    s.fire()
    expect(s.found).toHaveLength(2)
    // The same program again is still quiet.
    await s.w.handle(from("/opt/one/tool"))
    expect(s.found).toHaveLength(2)
  })
  it("suppresses nothing when the program's path cannot be read", async () => {
    const s = setup()
    const d = denial()
    const pathless = (msgId: string): OsDenial => ({ ...d, msgId, accessing: { identifier: "tool", pid: 30 } })
    await s.w.handle(pathless("8.1"))
    await s.w.handle(pathless("8.2"))
    s.tail.push("[tool-error] EPERM: pathless")
    s.fire()
    s.fire()
    expect(s.found).toHaveLength(2)
    await s.w.handle(pathless("8.3"))
    s.tail.push("[tool-error] EPERM: pathless again")
    s.fire()
    expect(s.found).toHaveLength(3)
  })
  it("counts a failure that lands while the session is being identified, and a repeat of an identical failure", async () => {
    const s = setup()
    // The failing line arrives between the denial and the end of attribution (a slow process table).
    const slow = createDenialWatcher({
      livePids: () => new Map([[30, "sess_a"]]), isKnownSession: () => true, liveSessionIds: () => ["sess_a"],
      readTable: async () => { s.tail.push("[tool-error] EPERM: same"); return [] }, readHints: async () => new Map(),
      readTail: () => [...s.tail], onCandidate: c => s.found.push(c), memory: createDenialMemory({ file: s.file }),
      after: (ms, fn) => { s.timers.push({ ms, fn, dead: false }); return { cancel: () => {} } },
    })
    await slow.handle(denial())
    s.fire()
    expect(s.found).toHaveLength(1)
    // The same line again, for another program: still a new failure.
    s.advance(0)
    await slow.handle(denial({ accessing: ["du", 30, "/usr/bin/du"] }))
    s.tail.push("[tool-error] EPERM: same")
    s.fire()
    expect(s.found).toHaveLength(2)
  })
  it("stays quiet after a restart: a new watcher on the same file knows it was raised, and a muted one never raises", async () => {
    const s = setup()
    await s.w.handle(denial())
    s.tail.push("[tool-error] EPERM")
    s.fire()
    expect(s.found).toHaveLength(1)
    const again = setup()
    expect(again.file).not.toBe(s.file) // separate files: the first one is the restart's input below
    const mem = createDenialMemory({ file: s.file, now: s.now })
    const key = s.w.keyOf(s.found[0]!)
    expect(mem.raisedWithin(key, 1000)).toBe(true)
    mem.recordRefusal(key); mem.recordRefusal(key)
    expect(mem.isMuted(key)).toBe(true)
  })
  it("counts, never raises, a denial with no session, an updater or a service without effect", async () => {
    const s = setup({ session: undefined })
    await s.w.handle(denial({ accessing: reader(777) }))
    await s.w.handle(denial({ service: "kTCCServiceDeveloperTool" }))
    expect(s.found).toHaveLength(0)
    expect(s.timers).toHaveLength(0)
    expect(s.w.digest.flush()?.byReason).toEqual({ "no-session": 1, "not-blocking": 1 })
  })
  it("does nothing after dispose", async () => {
    const s = setup()
    await s.w.handle(denial())
    s.tail.push("[tool-error] EPERM")
    s.w.dispose()
    s.fire()
    expect(s.found).toHaveLength(0)
  })
})

describe("message", () => {
  it("tells the agent what happened and what not to do", () => {
    const text = denialMessageText({ program: "find", count: 2, serviceInfo: { label: "Other apps' data", wants: "read another app's data" } })
    expect(text).toContain('"Other apps\' data"')
    expect(text).toContain('"find" (2 times)')
    expect(text).toContain("do not try to grant it yourself")
    expect(text).not.toContain("/")
  })
})

describe("memory across a restart", () => {
  const dirs: string[] = []
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
  const file = (): string => { const d = mkdtempSync(join(tmpdir(), "os-denials-")); dirs.push(d); return join(d, "m.json") }
  it("keeps 'raised' and 'refused twice' in a file a new instance reads, and ends the mute after 30 days", () => {
    const f = file()
    let t = 5_000_000
    const a = createDenialMemory({ file: f, now: () => t })
    const key = a.keyOf("worker", "svc", "find")
    expect(key).toMatch(/^[0-9a-f]{24}$/)
    a.markRaised(key)
    a.recordRefusal(key)
    expect(a.isMuted(key)).toBe(false)
    const b = createDenialMemory({ file: f, now: () => t })
    expect(b.raisedWithin(key, 1000)).toBe(true)
    b.recordRefusal(key)
    const c = createDenialMemory({ file: f, now: () => t })
    expect(c.isMuted(key)).toBe(true)
    expect(c.isMuted(c.keyOf("worker", "svc", "other"))).toBe(false)
    t += MUTE_MS + 1
    expect(createDenialMemory({ file: f, now: () => t }).isMuted(key)).toBe(false)
  })
  it("starts empty on a damaged file and holds no readable name", () => {
    const f = file()
    writeFileSync(f, "{not json")
    const m = createDenialMemory({ file: f })
    expect(m.isMuted("x")).toBe(false)
    m.markRaised(m.keyOf("agent-name", "svc", "prog"))
    const text = readFileSync(f, "utf8")
    expect(text).not.toContain("agent-name")
    expect(text).not.toContain("prog")
  })
})

describe("launchctl job attribution", () => {
  it("reads the label of each running job", () => {
    const m = parseLaunchctlList("PID\tStatus\tLabel\n-\t0\tcom.example.idle\n4242\t0\tlocal.probe-job\n")
    expect([...m]).toEqual([[4242, "local.probe-job"]])
  })
  it("takes the session from a label prefix, only when the registry knows it", () => {
    const deps = { isKnownSession: (id: string) => id === "sess_a" }
    expect(sessionOfLabel("sh.agentproto.sess_a.probe", deps)).toBe("sess_a")
    expect(sessionOfLabel("sh.agentproto.sess_zz.probe", deps)).toBeUndefined()
  })
  it("else takes the ONE live session whose output shows the label in a launchctl command", () => {
    const tails: Record<string, string[]> = { s1: ["[tool] launchctl submit -l local.probe-job -- node x.mjs"], s2: ["unrelated"], s3: ["launchctl submit -l local.probe-job"] }
    const mk = (ids: string[]) => ({ isKnownSession: () => true, liveSessionIds: () => ids, readTail: (id: string) => tails[id] ?? [] })
    expect(sessionOfLabel("local.probe-job", mk(["s1", "s2"]))).toBe("s1")
    expect(sessionOfLabel("local.probe-job", mk(["s1", "s3"]))).toBeUndefined()
    expect(sessionOfLabel("local.probe-job", mk(["s2"]))).toBeUndefined()
  })
  it("attributes a job that hangs off launchd and has no marker", async () => {
    const table = [
      { pid: 700, ppid: 1, uid: 501, rssKib: 0, cpuPercent: 0, elapsedSec: 0, args: "node probe.mjs" },
      { pid: 701, ppid: 700, uid: 501, rssKib: 0, cpuPercent: 0, elapsedSec: 0, args: "browser" },
    ]
    const id = await attributeToSession(701, {
      livePids: () => new Map(), isKnownSession: () => true, readTable: async () => table, readHints: async () => new Map(),
      readLabels: async () => new Map([[700, "local.probe-job"]]), liveSessionIds: () => ["s1"], readTail: () => ["launchctl submit -l local.probe-job"],
    })
    expect(id).toBe("s1")
  })
})

describe("memory file shapes", () => {
  it("rebuilds each entry and loses only a bad one", () => {
    const d = mkdtempSync(join(tmpdir(), "os-denials-"))
    const f = join(d, "m.json")
    writeFileSync(f, JSON.stringify({ a: null, b: { refused: 3 }, c: { raised: 9_000_000, refused: [1, "x", 2] }, d: [] }))
    const m = createDenialMemory({ file: f, now: () => 9_000_100 })
    expect(() => { m.isMuted("a"); m.isMuted("b"); m.recordRefusal("b"); m.markRaised("z") }).not.toThrow()
    expect(m.raisedWithin("c", 1000)).toBe(true)
    rmSync(d, { recursive: true, force: true })
  })
})

describe("assembler ttl", () => {
  it("drops an unfinished request older than ttl when a new one arrives", () => {
    const a = createTccAssembler({ ttlMs: 100 })
    a.feed(`AUTHREQ_CTX: msgID=1.1, function=x, service=${FILES}, preflight=no, query=1, client_dict=(null), daemon_dict=<private>`, 0)
    a.feed(`AUTHREQ_CTX: msgID=2.1, function=x, service=${FILES}, preflight=no, query=1, client_dict=(null), daemon_dict=<private>`, 1000)
    expect(a.size()).toBe(1)
  })
})
