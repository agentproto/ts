import { execFileSync, spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { RENAMED_APPS } from "@agentproto/apps"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MACHINE_SUBJECT } from "../evaluated.js"
import type { AccessRegistry, Binding } from "../format.js"
import { keepsAnOwner } from "../guards.js"
import { MAX_JOURNAL_BYTES, accessJournalPath, appendAccessJournal, readAccessJournal } from "../journal.js"
import { accessRegistryCopyPath, accessRegistryPath, MAX_REGISTRY_BYTES, readAccessRegistry } from "../read.js"
import { AccessWriteError, accessDrift, inspectAccessDrift, inspectAccessRepair, planAccessChange, withAccessLock, type RegistryChange } from "../write.js"
import { binding, identity, person } from "./fixtures.js"

const OLD_APP = Object.keys(RENAMED_APPS)[0]!
const NOW = new Date("2026-02-01T00:00:00Z")
const ACT = { act: "test", via: "machine", now: NOW }
const machine = identity(MACHINE_SUBJECT, { provider: "machine" })

/** Ada owns the host, through this machine and a Telegram account; Bob holds nothing. */
const first: RegistryChange = current => ({
  ...current,
  persons: [person("ada", { identities: [machine, identity("111")] }), person("bob")],
  bindings: [binding("own")],
})

let previousHome: string | undefined
let home: string

beforeEach(() => {
  previousHome = process.env.AGENTPROTO_HOME
  home = mkdtempSync(join(tmpdir(), "access-write-"))
  process.env.AGENTPROTO_HOME = home
})

afterEach(() => {
  if (previousHome === undefined) delete process.env.AGENTPROTO_HOME
  else process.env.AGENTPROTO_HOME = previousHome
  rmSync(home, { recursive: true, force: true })
})

const create = (change: RegistryChange = first) => withAccessLock(a => a.create(change, ACT), { replaceDirectory: true })
const write = (change: RegistryChange) => withAccessLock(a => a.write(change, ACT))
/** A write that goes on from a file the journal does not vouch for (edited by hand, or an act cut short). */
const over = (change: RegistryChange) =>
  withAccessLock(async a => a.write(change, ACT, { acceptDrift: inspectAccessDrift(await registry())?.seen }))
const restore = () => withAccessLock(a => a.repair({ restore: true }, ACT), { replaceDirectory: true })
const renew = () => withAccessLock(a => a.repair({ change: first }, ACT), { replaceDirectory: true })

const registry = async (): Promise<AccessRegistry> => {
  const read = await readAccessRegistry()
  if (read.state !== "ok") throw new Error(`registry ${read.state}`)
  return read.registry
}
const bytes = (): string => readFileSync(accessRegistryPath(), "utf8")
const mode = (path: string): number => statSync(path).mode & 0o777
const add = (...more: Binding[]): RegistryChange => c => ({ ...c, bindings: [...c.bindings, ...more] })
const without = (id: string): RegistryChange => c => ({ ...c, bindings: c.bindings.filter(b => b.id !== id) })
const ada = (change: Partial<AccessRegistry["persons"][number]>): RegistryChange => c => ({
  ...c,
  persons: c.persons.map(p => (p.id === "ada" ? { ...p, ...change } : p)),
})
const deny = (id: string, more: Partial<Binding> = {}): Binding => binding(id, { effect: "deny", ...more })

/** Puts a registry in place by hand, as an editor would. */
const byHand = (edit: (r: AccessRegistry) => unknown): void => writeFileSync(accessRegistryPath(), JSON.stringify(edit(JSON.parse(bytes()))))

async function refused(change: RegistryChange, message: RegExp): Promise<void> {
  const before = bytes()
  const journal = readFileSync(accessJournalPath(), "utf8")
  await expect(over(change)).rejects.toThrow(message)
  expect(bytes()).toBe(before)
  expect(readFileSync(accessJournalPath(), "utf8")).toBe(journal)
}

describe("writing the access registry", () => {
  it("creates it for the owner alone, with a copy and a journal line", async () => {
    await create()
    expect((await registry()).revision).toBe(1)
    expect(mode(dirname(accessRegistryPath()))).toBe(0o700)
    for (const path of [accessRegistryPath(), accessRegistryCopyPath(), accessJournalPath()]) expect(mode(path)).toBe(0o600)
    expect(readFileSync(accessRegistryCopyPath(), "utf8")).toBe(bytes())
    expect(readAccessJournal().entries).toEqual([{ at: NOW.toISOString(), act: "test", ids: ["ada", "bob", "own"], from: null, to: 1, sha256: expect.any(String), via: "machine" }])
  })

  it("never creates over a registry, and never writes over a missing or invalid one", async () => {
    await expect(write(first)).rejects.toThrow(/missing/)
    await create()
    await expect(create()).rejects.toThrow(/already exists/)
    writeFileSync(accessRegistryPath(), "{")
    await expect(write(first)).rejects.toThrow(/invalid/)
    await expect(create()).rejects.toThrow(/repair/)
    expect(bytes()).toBe("{")
  })

  it("does not start afresh over a registry that was lost: that one is repaired", async () => {
    await create()
    unlinkSync(accessRegistryPath())
    await expect(create()).rejects.toThrow(/was written here before.*repair it/)
    expect(readFileSync(accessRegistryCopyPath(), "utf8")).toContain('"ada"')
  })

  it("raises the revision by one, whatever the change says, and names what it touched", async () => {
    await create()
    const done = await write(c => ({ ...add(binding("more", { who: "user://bob", on: "host/folders/a" }))(c), revision: 40 }))
    expect(done.registry.revision).toBe(2)
    expect(done.ids).toEqual(["more"])
    expect(readAccessJournal().entries.at(-1)).toMatchObject({ ids: ["more"], from: 1, to: 2 })
  })

  it("writes only on the revision the change was shown on", async () => {
    await create()
    await expect(withAccessLock(a => a.write(add(), ACT, { shown: "another" }))).rejects.toThrow(/changed meanwhile/)
    expect((await registry()).revision).toBe(1)
  })

  it("refuses a result the strict reader would refuse", async () => {
    await create()
    await refused(add({ ...binding("bad"), given_at: "yesterday" }), /not be a valid registry: bindings\[1\]\.given_at/)
    await refused(add(binding("own")), /duplicate id/)
  })

  it("does not let a change function alter the registry it is compared with", async () => {
    await create()
    await refused(current => {
      // Edited in place: compared with itself, the new binding would pass for one already there.
      ;(current.bindings as Binding[]).push(deny("x", { who: "group://g" }))
      return current
    }, /binding x: who not evaluated/)
  })

  it("changes nothing when the journal cannot be written", async () => {
    await create()
    const before = bytes()
    unlinkSync(accessJournalPath())
    mkdirSync(accessJournalPath())
    await expect(write(add(deny("d", { who: "user://bob" })))).rejects.toMatchObject({ code: "journal" })
    expect(bytes()).toBe(before)
  })

  it("starts a new line after one torn by a crash", async () => {
    await create()
    writeFileSync(accessJournalPath(), `${readFileSync(accessJournalPath(), "utf8")}{"at":"2026`)
    expect(readAccessJournal().last).toBeUndefined()
    await over(add(deny("d", { who: "user://bob" })))
    expect(readAccessJournal().last?.to).toBe(2)
    expect(readAccessJournal().entries).toHaveLength(2)
  })
})

describe("bindings the engine does not evaluate", () => {
  const group = { id: "group://g", defined_on: "host", members: [], open: false }

  it.each<[string, Binding, RegExp]>([
    ["a deny on a group", deny("x", { who: "group://g" }), /binding x: who not evaluated/],
    ["another role", binding("x", { who: "user://bob", role: "role://viewer" }), /binding x: role not evaluated/],
    ["hours", deny("x", { who: "user://bob", when: { hours: "09:00-10:00" } }), /binding x: when\.hours not evaluated/],
    ["an unknown condition", deny("x", { who: "user://bob", when: { mood: "good" } }), /when \(unknown key\)/],
    ["a path that is none", deny("x", { who: "user://bob", on: "host/nothing/here" }), /binding x: on not evaluated/],
    ["a person not on record", deny("x", { who: "user://carol" }), /binding x: who not evaluated/],
  ])("refuses to add %s", async (_name, added, message) => {
    await create()
    await refused(add(added), message)
  })

  it("leaves those already there alone, lets them be removed, and refuses to change one", async () => {
    await create()
    byHand(r => ({ ...r, bindings: [...r.bindings, binding("old", { who: "user://bob", role: "role://viewer" })] }))
    await over(add(deny("d", { who: "user://bob" })))
    await refused(c => ({ ...c, bindings: c.bindings.map(b => (b.id === "old" ? { ...b, on: "host/folders/a" } : b)) }), /binding old: role/)
    await write(without("old"))
    expect((await registry()).bindings.map(b => b.id)).toEqual(["own", "d"])
  })

  it("refuses a change that makes an existing binding unevaluated", async () => {
    await create()
    await write(add(deny("d", { who: "user://bob", on: "host/folders/a" })))
    await refused(c => ({ ...c, persons: c.persons.filter(p => p.id !== "bob") }), /binding d: who not evaluated/)
  })

  it("never writes a deny on a rule-fed group, nor gives a rule to a denied one", async () => {
    await create()
    const fed = { ...group, rule: { source: "audience", ref: "letters" } }
    byHand(r => ({ ...r, groups: [fed] }))
    await refused(add(deny("x", { who: "group://g" })), /a deny cannot target a group filled by a rule/)
    byHand(r => ({ ...r, groups: [group], bindings: [...r.bindings, deny("held", { who: "group://g", on: "host/folders/a" })] }))
    await refused(c => ({ ...c, groups: [fed] }), /a deny cannot target a group filled by a rule/)
  })

  it("never adds a machine identity with another subject than the one", async () => {
    await create()
    await refused(ada({ identities: [machine, identity("elsewhere", { provider: "machine" })] }), /one subject only: "local"/)
  })
})

describe("bindings on an app", () => {
  const message = /nothing can be bound on an app or to an app yet.*closedApps/

  it.each<[string, Partial<Binding>]>([
    ["an app", { on: "host/apps/notes" }],
    ["a tool of an app", { on: "host/apps/notes/tools/send" }],
    ["data of an app", { on: "host/apps/notes/data/pages" }],
    ["the old id of a renamed app", { on: `host/apps/${encodeURIComponent(OLD_APP)}` }],
    ["whom it names is an app", { who: "app://notes", on: "host/folders/a" }],
  ])("refuses an allow and a deny on %s", async (_name, more) => {
    await create()
    await refused(add(binding("x", { who: "user://bob", ...more })), message)
    await refused(add(deny("x", { who: "user://bob", ...more })), message)
  })

  it("leaves one already there, refuses to change it and lets it be removed", async () => {
    await create()
    byHand(r => ({ ...r, bindings: [...r.bindings, deny("old", { who: "user://bob", on: "host/apps/notes" })] }))
    await over(add(deny("d", { who: "user://bob" })))
    await refused(c => ({ ...c, bindings: c.bindings.map(b => (b.id === "old" ? { ...b, on: "host/apps/other" } : b)) }), message)
    await write(without("old"))
    expect((await registry()).bindings.map(b => b.id)).toEqual(["own", "d"])
  })
})

describe("the last owner", () => {
  const only = (...identities: AccessRegistry["persons"][number]["identities"]) => ada({ identities })

  it.each<[string, RegistryChange]>([
    ["left with an agent key", only(identity("k", { provider: "agent-key" }))],
    ["left with a signed link", only(identity("l", { provider: "signed-link" }))],
    ["left with an adapter nobody knows", only(identity("u", { provider: "carrier-pigeon" }))],
    ["left with a suspended identity", only({ ...machine, state: "suspended" })],
    ["left with a pending identity", only({ ...machine, state: "pending" })],
    ["left with no identity", only()],
    ["disabled", ada({ state: "disabled" })],
    ["no longer bound", without("own")],
    ["bound until a date", c => ({ ...c, bindings: [binding("own", { until: "2027-01-01T00:00:00Z" })] })],
    ["bound under a condition", c => ({ ...c, bindings: [binding("own", { when: { channel: ["machine"] } })] })],
    ["bound below the host only", c => ({ ...c, bindings: [binding("own", { on: "host/folders/a" })] })],
    ["bound by a list of permissions", c => ({ ...c, bindings: [binding("own", { permissions: ["app.screen.open"] })] })],
    ["owner on the host until a date, and for good below it only", c => ({ ...c, bindings: [binding("own", { until: "2027-01-01T00:00:00Z" }), binding("low", { on: "host/folders/a" })] })],
    ["owner on the host until a date, with a lasting list beside it", c => ({ ...c, bindings: [binding("own", { until: "2027-01-01T00:00:00Z" }), binding("list", { permissions: ["app.screen.open"] })] })],
    ["denied at the host", add(deny("d", { who: "user://ada" }))],
    ["denied by a deny on everyone", add(deny("d", { who: "public://all" }))],
    ["denied one permission at the host", add(deny("d", { who: "public://all", permissions: ["app.data.read"] }))],
    ["denied until later", add(deny("d", { who: "public://all", until: "2027-01-01T00:00:00Z" }))],
  ])("refuses the owner %s", async (_name, change) => {
    await create()
    await refused(change, /no active owner of the host/)
  })

  it.each<[string, RegistryChange]>([
    ["a deny lower in the tree", add(deny("d", { who: "public://all", on: "host/folders/a" }))],
    ["a deny that has ended", add(deny("d", { who: "public://all", until: "2026-01-01T00:00:00Z" }))],
    ["a deny on a channel another identity does not use", add(deny("d", { who: "public://all", when: { channel: ["telegram"] } }))],
    ["the Telegram account alone", only(identity("111"))],
  ])("accepts %s", async (_name, change) => {
    await create()
    await write(change)
    expect(keepsAnOwner(await registry(), NOW)).toBe(true)
  })

  it("lifts a deny freely only when nothing else changes with it", async () => {
    await create()
    byHand(r => ({ ...r, bindings: [...r.bindings, deny("one", { who: "public://all" }), deny("two", { who: "public://all" })] }))
    await refused(c => ada({ state: "disabled" })(without("one")(c)), /no active owner/)
  })

  it("counts a machine identity with its one subject only", () => {
    const of = (subject: string): AccessRegistry => ({
      version: 1,
      revision: 1,
      persons: [person("ada", { identities: [identity(subject, { provider: "machine" })] })],
      bindings: [binding("own")],
      roles: [],
      groups: [],
      agents: [],
    })
    expect(keepsAnOwner(of(MACHINE_SUBJECT), NOW)).toBe(true)
    expect(keepsAnOwner(of("another"), NOW)).toBe(false)
  })

  it("lets a deny be lifted even while another still keeps every owner out", async () => {
    await create()
    byHand(r => ({ ...r, bindings: [...r.bindings, deny("one", { who: "public://all" }), deny("two", { who: "public://all" })] }))
    await over(without("one"))
    await write(without("two"))
    expect(keepsAnOwner(await registry(), NOW)).toBe(true)
  })

  it("does not take a removal of an allow for the lifting of a deny", async () => {
    await create()
    byHand(r => ({ ...r, bindings: [...r.bindings, deny("one", { who: "public://all" })] }))
    await refused(without("own"), /no active owner/)
  })
})

// A child process loads the sources themselves: Node strips the types, and this points `./x.js` at `./x.ts`.
const HOOK = `
import { registerHooks } from "node:module"
import { existsSync } from "node:fs"
registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith(".") && specifier.endsWith(".js")) {
    const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL)
    if (existsSync(source)) return { url: source.href, shortCircuit: true }
  }
  return next(specifier, context)
} })
`
const WRITE_MODULE = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "write.ts")).href

/** Adds `count` bindings of its own, one write each; `count` 0 writes until killed. */
const WRITER = `${HOOK}
const { inspectAccessDrift, withAccessLock } = await import(${JSON.stringify(WRITE_MODULE)})
const [name, count] = process.argv.slice(1)
for (let i = 0; count === "0" || i < Number(count); i++) {
  const added = { id: name + "-" + i, who: "user://bob", role: "role://owner", on: "host/folders/a", given_by: "system", given_at: "2026-01-02T03:04:05Z", origin: "manual" }
  await withAccessLock(async a => a.write(c => ({ ...c, bindings: [...c.bindings, added] }), { act: "test", via: "machine" }, { acceptDrift: inspectAccessDrift((await a.read()).registry)?.seen }), { waitMs: 60000 })
  console.log("wrote")
}
`

const children: Array<ReturnType<typeof spawn>> = []
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
})

function writer(name: string, count: number) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", WRITER, name, String(count)], { stdio: ["ignore", "pipe", "inherit"], env: process.env })
  children.push(child)
  return {
    child,
    wrote: new Promise<void>(resolve => child.stdout.once("data", () => resolve())),
    done: new Promise<number | null>(resolve => child.on("exit", code => resolve(code))),
  }
}

describe("writers in other processes", () => {
  it("two writing at once lose nothing", async () => {
    await create()
    const writers = [writer("a", 25), writer("b", 25)]
    expect(await Promise.all(writers.map(w => w.done))).toEqual([0, 0])
    const after = await registry()
    expect(after.revision).toBe(51)
    expect(new Set(after.bindings.map(b => b.id)).size).toBe(51)
    expect(readAccessJournal().entries.map(e => e.to)).toEqual(Array.from({ length: 51 }, (_, i) => i + 1))
  }, 90_000)

  it("one killed in the middle leaves a registry that reads, and the next write goes through", async () => {
    await create()
    for (let round = 0; round < 6; round++) {
      const w = writer(`k${round}`, 0)
      await w.wrote
      await new Promise(resolve => setTimeout(resolve, round * 7))
      w.child.kill("SIGKILL")
      await w.done
      expect((await readAccessRegistry()).state).toBe("ok")
    }
    await over(add(deny("after", { who: "user://bob" })))
    expect((await registry()).bindings.at(-1)?.id).toBe("after")
  }, 90_000)
})

describe("repairing", () => {
  const broken = (): string[] => readdirSync(dirname(accessRegistryPath())).filter(name => name.startsWith("registry.broken-"))

  it.each<[string, () => void]>([
    ["missing", () => unlinkSync(accessRegistryPath())],
    ["corrupt", () => writeFileSync(accessRegistryPath(), "{ not json")],
    ["writable by others", () => chmodSync(accessRegistryPath(), 0o666)],
    ["in a directory writable by others", () => chmodSync(dirname(accessRegistryPath()), 0o777)],
  ])("restores the current copy of a registry that is %s, and says so in the journal", async (name, damage) => {
    await create()
    await write(add(deny("d", { who: "user://bob" })))
    damage()
    expect((await inspectAccessRepair()).restorable).toBe(true)
    await restore()
    const after = await registry()
    expect(after.revision).toBe(2)
    expect(after.bindings.map(b => b.id)).toEqual(["own", "d"])
    expect(mode(accessRegistryPath())).toBe(0o600)
    expect(mode(dirname(accessRegistryPath()))).toBe(0o700)
    expect(readAccessJournal().entries.at(-1)).toMatchObject({ from: 2, to: 2 })
    expect(broken()).toHaveLength(name === "missing" ? 0 : 1)
  })

  it("keeps the broken file as it was", async () => {
    await create()
    writeFileSync(accessRegistryPath(), "{ not json")
    await restore()
    expect(readFileSync(join(dirname(accessRegistryPath()), broken()[0]!), "utf8")).toBe("{ not json")
  })

  it("does not bring a withdrawn account back from a stale copy", async () => {
    await create()
    const stale = bytes()
    await write(ada({ identities: [machine] }))
    writeFileSync(accessRegistryCopyPath(), stale)
    writeFileSync(accessRegistryPath(), "{")
    const state = await inspectAccessRepair()
    expect(state.restorable).toBe(false)
    expect(state.lost.map(e => e.ids)).toEqual([["ada"]])
    await expect(restore()).rejects.toThrow(/not restored/)
    await renew()
    expect((await registry()).revision).toBe(3)
    expect(broken()).toHaveLength(1)
  })

  it("does not restore a copy the journal cannot vouch for", async () => {
    await create()
    unlinkSync(accessJournalPath())
    writeFileSync(accessRegistryPath(), "{")
    expect((await inspectAccessRepair()).restorable).toBe(false)
  })

  it("does not restore a copy that is writable by others", async () => {
    await create()
    chmodSync(accessRegistryCopyPath(), 0o666)
    unlinkSync(accessRegistryPath())
    expect(await inspectAccessRepair()).not.toHaveProperty("copy")
  })

  it("works with no record at all", async () => {
    expect((await inspectAccessRepair()).read.state).toBe("missing")
    await renew()
    expect((await registry()).revision).toBe(1)
  })

  it("replaces an access directory that is a link, leaving what it pointed to", async () => {
    const elsewhere = mkdtempSync(join(tmpdir(), "access-elsewhere-"))
    symlinkSync(elsewhere, dirname(accessRegistryPath()))
    await renew()
    expect((await registry()).revision).toBe(1)
    expect(readdirSync(elsewhere)).toEqual([])
    rmSync(elsewhere, { recursive: true, force: true })
  })

  it("leaves a registry that reads alone", async () => {
    await create()
    await expect(restore()).rejects.toThrow(AccessWriteError)
    await expect(renew()).rejects.toThrow(/nothing to repair/)
    expect(existsSync(accessRegistryPath())).toBe(true)
  })
})

describe("a journal that is there but cannot be trusted", () => {
  const moved = (): string => join(home, "moved.jsonl")

  it.each<[string, () => void, RegExp?]>([
    [
      "a link",
      () => {
        writeFileSync(moved(), readFileSync(accessJournalPath()), { mode: 0o600 })
        unlinkSync(accessJournalPath())
        symlinkSync(moved(), accessJournalPath())
      },
      /not a regular file/,
    ],
    [
      "a pipe",
      () => {
        unlinkSync(accessJournalPath())
        execFileSync("mkfifo", [accessJournalPath()])
      },
    ],
    ["writable by others", () => chmodSync(accessJournalPath(), 0o622)],
    ["another user's", () => void vi.spyOn(process as { getuid(): number }, "getuid").mockReturnValue(process.getuid!() + 1)],
    ["too large", () => truncateSync(accessJournalPath(), MAX_JOURNAL_BYTES + 1)],
  ])("is not read as empty when it is %s, and nothing is written", async (_name, damage, why = /./) => {
    await create()
    damage()
    try {
      expect(readAccessJournal()).toMatchObject({ entries: [], unreadable: expect.stringMatching(why) })
      expect(() => appendAccessJournal({ at: NOW.toISOString(), act: "x", ids: [], from: 1, to: 2, via: "machine" })).toThrow()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it("stops an ordinary write, a first registry and a repair", async () => {
    await create()
    chmodSync(accessJournalPath(), 0o622)
    await expect(over(add())).rejects.toMatchObject({ code: "journal" })
    unlinkSync(accessRegistryPath())
    unlinkSync(accessRegistryCopyPath())
    await expect(create()).rejects.toThrow(/writable by group or others/)
    await expect(renew()).rejects.toMatchObject({ code: "journal" })
    expect((await readAccessRegistry()).state).toBe("missing")
  })

  it("does not let a repair restore", async () => {
    await create()
    chmodSync(accessJournalPath(), 0o622)
    unlinkSync(accessRegistryPath())
    expect((await inspectAccessRepair()).restorable).toBe(false)
    await expect(restore()).rejects.toMatchObject({ code: "journal" })
  })
})

describe("a first registry where one may have been", () => {
  it("is refused over a copy, even with no journal", async () => {
    await create()
    unlinkSync(accessRegistryPath())
    unlinkSync(accessJournalPath())
    await expect(create()).rejects.toThrow(/its copy is there/)
  })

  it("is refused over a journal whose only line is torn", async () => {
    mkdirSync(dirname(accessJournalPath()), { recursive: true })
    writeFileSync(accessJournalPath(), '{"at":"2026', { mode: 0o600 })
    await expect(create()).rejects.toThrow(/journal shows it/)
  })
})

describe("a registry the journal did not write", () => {
  it("is written only when the difference was accepted, which settles it", async () => {
    await create()
    byHand(r => ({ ...r, persons: r.persons.map(p => ({ ...p, name: "Someone else" })) }))
    expect(accessDrift(await registry())).toMatch(/changed by hand/)
    await expect(write(add())).rejects.toMatchObject({ code: "drift" })
    await over(add(deny("d", { who: "user://bob" })))
    expect(accessDrift(await registry())).toBeUndefined()
  })

  it("is told apart from an act that never landed, which locks nobody out", async () => {
    await create()
    appendAccessJournal({ at: NOW.toISOString(), act: "deny", ids: ["d"], from: 1, to: 2, sha256: "never", via: "machine" })
    expect(accessDrift(await registry())).toMatch(/revision 2 \(deny, .*did not land/)
    await over(add(deny("d", { who: "user://bob" })))
    expect(accessDrift(await registry())).toBeUndefined()
  })

  it("is one when the journal is gone", async () => {
    await create()
    unlinkSync(accessJournalPath())
    expect(accessDrift(await registry())).toMatch(/no line/)
  })
})

describe("what repair restores", () => {
  it("not a copy of the right revision with another content", async () => {
    await create()
    const copy = JSON.parse(bytes()) as AccessRegistry
    writeFileSync(accessRegistryCopyPath(), JSON.stringify({ ...copy, persons: [...copy.persons, person("eve", { identities: [identity("666")] })] }))
    writeFileSync(accessRegistryPath(), "{")
    expect((await inspectAccessRepair()).restorable).toBe(false)
    await expect(restore()).rejects.toThrow(/not restored/)
  })

  it("not a copy on the word of a line without a digest", async () => {
    await create()
    const { sha256: _, ...line } = readAccessJournal().last!
    writeFileSync(accessJournalPath(), `${JSON.stringify(line)}\n`)
    unlinkSync(accessRegistryPath())
    expect((await inspectAccessRepair()).restorable).toBe(false)
  })

  it("a registry where a deny keeps every owner out, as it was written", async () => {
    await create()
    byHand(r => ({ ...r, bindings: [...r.bindings, deny("one", { who: "public://all" }), deny("two", { who: "public://all" })] }))
    await over(without("one"))
    unlinkSync(accessRegistryPath())
    await restore()
    expect((await registry()).bindings.map(b => b.id)).toEqual(["own", "two"])
  })

  it("nothing from behind a link at the access directory", async () => {
    await create()
    const directory = dirname(accessRegistryPath())
    renameSync(directory, `${directory}-elsewhere`)
    symlinkSync(`${directory}-elsewhere`, directory)
    const state = await inspectAccessRepair()
    expect(state).not.toHaveProperty("copy")
    expect(state.restorable).toBe(false)
  })

  it("nothing else than what was shown", async () => {
    await create()
    writeFileSync(accessRegistryPath(), "{")
    const { shown } = await inspectAccessRepair()
    writeFileSync(accessRegistryCopyPath(), "{")
    await expect(withAccessLock(a => a.repair({ change: first }, ACT, shown))).rejects.toMatchObject({ code: "changed" })
    expect(bytes()).toBe("{")
  })
})

describe("a new record put in place by repair", () => {
  it("starts above the revisions of the copy and of the broken file", async () => {
    await create()
    unlinkSync(accessJournalPath())
    writeFileSync(accessRegistryCopyPath(), JSON.stringify({ ...JSON.parse(bytes()), revision: 10 }))
    writeFileSync(accessRegistryPath(), '{"revision": 20}')
    await renew()
    expect((await registry()).revision).toBe(21)
  })

  it("keeps the old copy aside and says what it kept", async () => {
    await create()
    const copy = readFileSync(accessRegistryCopyPath(), "utf8")
    writeFileSync(accessRegistryPath(), "{")
    const { kept } = await renew()
    expect(kept).toHaveLength(2)
    expect(readFileSync(kept![1]!, "utf8")).toBe(copy)
    expect(mode(kept![1]!)).toBe(0o600)
  })
})

it("refuses a registry too large to be read back", async () => {
  await create()
  const current = await registry()
  const many = Array.from({ length: 4_000 }, (_, i) => deny(`d${i}`, { who: "user://bob", on: `host/folders/${"a".repeat(1_500)}` }))
  expect(JSON.stringify(many).length).toBeGreaterThan(MAX_REGISTRY_BYTES)
  expect(() => planAccessChange(current, add(...many))).toThrow(/too large/)
})

/** Runs a repair that dies just before, or just after, its `at`-th rename or chmod. */
const DYING = `${HOOK}
const fs = (await import("node:fs")).default
const { syncBuiltinESMExports } = await import("node:module")
const [how, at] = process.argv.slice(1)
let step = 0
const die = () => { if (++step === Number(at)) process.kill(process.pid, "SIGKILL") }
for (const [object, name] of [[fs, "renameSync"], [fs, "chmodSync"]]) {
  const real = object[name]
  object[name] = (...args) => { die(); const out = real(...args); die(); return out }
}
const rename = fs.promises.rename
fs.promises.rename = async (...args) => { die(); const out = await rename(...args); die(); return out }
syncBuiltinESMExports()
const { withAccessLock } = await import(${JSON.stringify(WRITE_MODULE)})
const fresh = c => ({ ...c,
  persons: [{ id: "new", name: "New", state: "active", created_by: "system", identities: [{ provider: "machine", subject: "local", origin: "linked", linked_by: "system", added_at: "2026-01-02T03:04:05Z", proved_at: null, state: "active" }] }],
  bindings: [{ id: "n", who: "user://new", role: "role://owner", on: "host", effect: "allow", given_by: "system", given_at: "2026-01-02T03:04:05Z", origin: "manual" }] })
await withAccessLock(a => a.repair(how === "restore" ? { restore: true } : { change: fresh }, { act: "test", via: "machine" }), { replaceDirectory: true })
`

describe("a repair killed at each step", () => {
  const PLANTED = "666"
  const plant = (): void => byHand(r => ({ ...r, persons: [...r.persons, person("eve", { identities: [identity(PLANTED)] })] }))
  const dies = (how: string, at: number): Promise<boolean> => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", DYING, how, String(at)], { stdio: ["ignore", "ignore", "inherit"], env: process.env })
    children.push(child)
    return new Promise((resolve, reject) =>
      child.on("exit", (code, signal) => (signal === "SIGKILL" ? resolve(true) : code === 0 ? resolve(false) : reject(new Error(`exit ${code}`)))),
    )
  }

  it.each<[string, string, () => void]>([
    ["restoring over a file writable by others", "restore", () => (plant(), chmodSync(accessRegistryPath(), 0o666))],
    ["restoring in a directory writable by others", "restore", () => (plant(), chmodSync(dirname(accessRegistryPath()), 0o777))],
    ["starting anew over a file writable by others", "change", () => (plant(), chmodSync(accessRegistryPath(), 0o666))],
  ])("leaves a missing or unusable registry, or the new one: %s", async (_name, how, damage) => {
    let at = 1
    for (; ; at++) {
      rmSync(home, { recursive: true, force: true })
      mkdirSync(home)
      await create()
      damage()
      const died = await dies(how, at)
      const read = await readAccessRegistry()
      if (read.state === "ok") {
        const subjects = read.registry.persons.flatMap(p => p.identities.map(i => i.subject))
        expect(subjects).not.toContain(PLANTED)
        expect(read.registry.persons[0]!.id).toBe(how === "restore" ? "ada" : "new")
      } else if (how === "restore") {
        // Cut short, it can be run again and ends where it was going.
        expect((await inspectAccessRepair()).restorable).toBe(true)
        await restore()
        expect((await registry()).persons.map(p => p.id)).toEqual(["ada", "bob"])
      } else {
        await renew()
        expect((await registry()).persons.map(p => p.id)).toEqual(["ada", "bob"])
      }
      if (!died) break
    }
    expect(at).toBeGreaterThan(6)
  }, 240_000)
})

describe("an accepted drift", () => {
  const drifted = async (): Promise<NonNullable<ReturnType<typeof inspectAccessDrift>>> => {
    await create()
    byHand(r => ({ ...r, persons: r.persons.map(p => ({ ...p, name: `${p.name}!` })) }))
    return inspectAccessDrift(await registry())!
  }
  const writeOn = (seen: ReturnType<typeof inspectAccessDrift>) => withAccessLock(a => a.write(add(deny("d", { who: "user://bob" })), ACT, { acceptDrift: seen?.seen }))

  it("is the one that was shown: a journal line added since refuses it", async () => {
    const seen = await drifted()
    appendAccessJournal({ at: NOW.toISOString(), act: "other", ids: [], from: 1, to: 2, via: "machine" })
    await expect(writeOn(seen)).rejects.toMatchObject({ code: "changed" })
  })

  it("is the one that was shown: a file changed since refuses it", async () => {
    const seen = await drifted()
    byHand(r => ({ ...r, persons: r.persons.map(p => ({ ...p, name: `${p.name}?` })) }))
    await expect(writeOn(seen)).rejects.toMatchObject({ code: "changed" })
    await writeOn(inspectAccessDrift(await registry()))
  })

  it("counts a torn last line of the journal", async () => {
    await create()
    writeFileSync(accessJournalPath(), "{", { flag: "a" })
    expect(accessDrift(await registry())).toMatch(/cut short/)
    await expect(write(add(deny("d", { who: "user://bob" })))).rejects.toMatchObject({ code: "drift" })
  })
})

describe("what repair looks at", () => {
  const brokenAt = async (text: string): Promise<number> => {
    writeFileSync(accessRegistryPath(), text)
    return (await inspectAccessRepair()).nextRevision
  }

  it("takes no revision from a file that is too large, absurd, or behind a link", async () => {
    await create()
    expect(await brokenAt('{"revision":41,"x":1}')).toBe(42)
    expect(await brokenAt(`{"revision":41,"x":"${"a".repeat(MAX_REGISTRY_BYTES)}"}`)).toBe(2)
    expect(await brokenAt('{"revision":10000000000000}')).toBe(2)
    unlinkSync(accessRegistryPath())
    writeFileSync(join(home, "elsewhere"), '{"revision":41}')
    symlinkSync(join(home, "elsewhere"), accessRegistryPath())
    expect((await inspectAccessRepair()).nextRevision).toBe(2)
    unlinkSync(accessRegistryPath())
    mkdirSync(accessRegistryPath())
    expect((await inspectAccessRepair()).nextRevision).toBe(2)
  })

  it("goes above the copy's revision when the journal is gone", async () => {
    await create()
    writeFileSync(accessRegistryCopyPath(), '{"revision":17}')
    unlinkSync(accessJournalPath())
    expect(await brokenAt("{")).toBe(18)
  })

  it("is not repaired when the journal changed since it was shown", async () => {
    await create()
    writeFileSync(accessRegistryPath(), "{")
    const { shown } = await inspectAccessRepair()
    appendAccessJournal({ at: NOW.toISOString(), act: "other", ids: [], from: 1, to: 2, via: "machine" })
    await expect(withAccessLock(a => a.repair({ change: first }, ACT, shown), { replaceDirectory: true })).rejects.toMatchObject({ code: "changed" })
  })
})
