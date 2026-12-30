import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { RENAMED_APPS } from "@agentproto/apps"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MACHINE_SUBJECT } from "../evaluated.js"
import type { AccessRegistry, Binding } from "../format.js"
import { keepsAnOwner } from "../guards.js"
import { accessJournalPath, readAccessJournal } from "../journal.js"
import { accessRegistryCopyPath, accessRegistryPath, readAccessRegistry } from "../read.js"
import { AccessWriteError, inspectAccessRepair, withAccessLock, type RegistryChange } from "../write.js"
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
  await expect(write(change)).rejects.toThrow(message)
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
    expect(readAccessJournal().entries).toEqual([{ at: NOW.toISOString(), act: "test", ids: ["ada", "bob", "own"], from: null, to: 1, via: "machine" }])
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
    await expect(create()).rejects.toThrow(/was written here before/)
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
    await expect(withAccessLock(a => a.write(add(), ACT, 7))).rejects.toThrow(/changed meanwhile/)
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
    expect(readAccessJournal().lastRevision).toBeUndefined()
    await write(add(deny("d", { who: "user://bob" })))
    expect(readAccessJournal().lastRevision).toBe(2)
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
    await write(add(deny("d", { who: "user://bob" })))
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
    await write(add(deny("d", { who: "user://bob" })))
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
    await write(without("one"))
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
const { withAccessLock } = await import(${JSON.stringify(WRITE_MODULE)})
const [name, count] = process.argv.slice(1)
for (let i = 0; count === "0" || i < Number(count); i++) {
  const added = { id: name + "-" + i, who: "user://bob", role: "role://owner", on: "host/folders/a", given_by: "system", given_at: "2026-01-02T03:04:05Z", origin: "manual" }
  await withAccessLock(a => a.write(c => ({ ...c, bindings: [...c.bindings, added] }), { act: "test", via: "machine" }), { waitMs: 60000 })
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
    await write(add(deny("after", { who: "user://bob" })))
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
    expect(after.revision).toBe(3)
    expect(after.bindings.map(b => b.id)).toEqual(["own", "d"])
    expect(mode(accessRegistryPath())).toBe(0o600)
    expect(mode(dirname(accessRegistryPath()))).toBe(0o700)
    expect(readAccessJournal().entries.at(-1)).toMatchObject({ from: 2, to: 3 })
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
