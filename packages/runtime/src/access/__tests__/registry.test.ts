import { execFileSync } from "node:child_process"
import { chmodSync, closeSync, constants, openSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decide } from "../decide.js"
import { personIds, unevaluatedParts } from "../evaluated.js"
import { hasDuplicateKey } from "../json-keys.js"
import { INVALID_MESSAGE, MAX_REGISTRY_BYTES, MISSING_MESSAGE, accessRegistryPath, readAccessRegistry, registryRead } from "../read.js"
import { binding, identity, person, raw } from "./fixtures.js"

/** A path whose `lstat` answers as a regular file: something swapped in right after the check. */
const swapped = vi.hoisted(() => ({ path: undefined as string | undefined }))
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  const lstat = async (path: string) => (path === swapped.path ? fs.lstat(import.meta.filename) : fs.lstat(path))
  return { ...fs, lstat }
})

const posix = process.platform !== "win32"
let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "access-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
})

afterEach(() => {
  swapped.path = undefined
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function accessDir(): void {
  mkdirSync(join(home, "access"), { recursive: true })
  chmodSync(join(home, "access"), 0o700)
}

function write(content: unknown, mode = 0o600): void {
  accessDir()
  writeFileSync(accessRegistryPath(), typeof content === "string" ? content : JSON.stringify(content))
  chmodSync(accessRegistryPath(), mode)
}

describe("reader", () => {
  it("reads afresh at every call", async () => {
    expect((await readAccessRegistry()).state).toBe("missing")
    write(raw())
    expect(await readAccessRegistry()).toMatchObject({ state: "ok", registry: { revision: 3 }, warnings: [] })
    write(raw({ revision: 4 }))
    expect(await readAccessRegistry()).toMatchObject({ registry: { revision: 4 } })
  })

  const missing = { state: "missing", message: MISSING_MESSAGE }

  it("reads no file as missing, with or without the directory", async () => {
    expect(await readAccessRegistry()).toEqual(missing)
    accessDir()
    expect(await readAccessRegistry()).toEqual(missing)
  })

  it("reads an unusable registry as invalid, with a sentence free of paths", async () => {
    write("{")
    expect(await readAccessRegistry()).toEqual({ state: "invalid", reason: "the registry is not JSON", message: INVALID_MESSAGE })
    for (const message of [MISSING_MESSAGE, INVALID_MESSAGE]) {
      expect(message).toMatch(/on the machine/)
      expect(message).not.toMatch(/[/\\]|registry\.json/)
    }
  })

  it("reads an `access` that is not a directory as invalid", async () => {
    writeFileSync(join(home, "access"), "")
    expect(await readAccessRegistry()).toMatchObject({ state: "invalid", reason: "the access directory is not a directory" })
  })

  it("refuses an `access` directory that is a symlink, even a dangling one", async () => {
    symlinkSync(join(home, "elsewhere"), join(home, "access"))
    expect((await readAccessRegistry()).state).toBe("invalid")
    mkdirSync(join(home, "elsewhere"), { mode: 0o700 })
    expect((await readAccessRegistry()).state).toBe("invalid")
  })

  it.runIf(posix).each([0o770, 0o707])("refuses an `access` directory of mode %o", async mode => {
    write(raw())
    chmodSync(join(home, "access"), mode)
    expect(await readAccessRegistry()).toMatchObject({ reason: "the access directory is writable by group or others" })
  })

  it.runIf(posix)("refuses an `access` directory of another user", async () => {
    accessDir()
    const uid = process.getuid!()
    const spy = vi.spyOn(process as NodeJS.Process & { getuid: () => number }, "getuid").mockReturnValue(uid + 1)
    try {
      expect(await readAccessRegistry()).toMatchObject({ reason: "the access directory is not owned by the current user" })
    } finally {
      spy.mockRestore()
    }
  })

  it.runIf(posix)("accepts a file others may read", async () => {
    write(raw(), 0o644)
    expect((await readAccessRegistry()).state).toBe("ok")
  })

  it.runIf(posix)("refuses a pipe without waiting for a writer, even one swapped in after the check", async () => {
    accessDir()
    execFileSync("mkfifo", [accessRegistryPath()])
    const refused = { state: "invalid", reason: "the registry is not a regular file" }
    expect(await readAccessRegistry()).toMatchObject(refused)
    swapped.path = accessRegistryPath()
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<"hung">(resolve => (timer = setTimeout(() => resolve("hung"), 2000)))
    const result = await Promise.race([readAccessRegistry(), late])
    clearTimeout(timer)
    // Release a blocked open, so that a failure reports instead of hanging.
    if (result === "hung") closeSync(openSync(accessRegistryPath(), constants.O_WRONLY))
    expect(result).toMatchObject(refused)
  })

  it("refuses a file too large even when it is valid", async () => {
    write(JSON.stringify(raw()) + " ".repeat(MAX_REGISTRY_BYTES))
    expect(await readAccessRegistry()).toMatchObject({ reason: "the registry is too large" })
  })

  it.each([
    ["a deny turned into an allow", '"effect":"deny","effect":"allow"'],
    ["a key spelled with an escape", '"effect":"deny","effec\\u0074" : "allow"'],
  ])("refuses %s", async (_, keys) => {
    write(JSON.stringify(raw({ bindings: [binding("b")] })).replace('"effect":"allow"', keys))
    expect(await readAccessRegistry()).toMatchObject({ reason: "the registry names a key twice" })
  })

  it.runIf(posix)("reads a file it may not open as invalid", async () => {
    write(raw(), 0o000)
    // Root opens it anyway.
    if (process.getuid!() !== 0) expect((await readAccessRegistry()).state).toBe("invalid")
  })

  it("refuses a file that is not JSON", async () => {
    write("{")
    expect((await readAccessRegistry()).state).toBe("invalid")
  })

  it("refuses a directory and a symlink", async () => {
    accessDir()
    mkdirSync(accessRegistryPath())
    expect((await readAccessRegistry()).state).toBe("invalid")
    rmSync(accessRegistryPath(), { recursive: true })
    const target = join(home, "elsewhere.json")
    writeFileSync(target, JSON.stringify(raw()), { mode: 0o600 })
    symlinkSync(target, accessRegistryPath())
    expect((await readAccessRegistry()).state).toBe("invalid")
  })

  it.runIf(posix).each([0o620, 0o602])("refuses mode %o", async mode => {
    write(raw(), mode)
    expect(await readAccessRegistry()).toMatchObject({ state: "invalid", reason: "the registry is writable by group or others" })
  })

  it.runIf(posix)("refuses a file of another user", async () => {
    write(raw())
    const uid = process.getuid!()
    // The directory is checked first, with the true user.
    const spy = vi.spyOn(process as NodeJS.Process & { getuid: () => number }, "getuid").mockReturnValueOnce(uid).mockReturnValue(uid + 1)
    try {
      expect(await readAccessRegistry()).toMatchObject({ state: "invalid", reason: "the registry is not owned by the current user" })
    } finally {
      spy.mockRestore()
    }
  })
})

const without = (o: object, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key))
const withPerson = (more: object) => raw({ persons: [{ ...person("ada"), ...more }] })
const withIdentity = (more: object) => withPerson({ identities: [{ ...identity("1"), ...more }] })
const withBinding = (more: object) => raw({ bindings: [{ ...binding("b"), ...more }] })
const role = { id: "role://custom/r", title: "R", source: "custom", defined_on: "host", permissions: ["app.data.read"] }
const group = { id: "group://g", defined_on: "host", members: ["user://ada"], open: false }
const agent = { id: "session://s", serves: null, started_by: "user://ada" }

describe("duplicate keys", () => {
  const twice = (text: string) => hasDuplicateKey(text, JSON.parse(text))

  it("finds one at any depth and only a real one", () => {
    expect(twice('{"a":[{"b":{"c":1,\n"c" :2}}]}')).toBe(true)
    expect(twice('{"__proto__":1,"__proto__":2}')).toBe(true)
    expect(twice('{"a":"x\\":","b":["a:",{"a":"\\\\"}],"c\\"":{}}')).toBe(false)
  })

  it("stays linear on a large file", () => {
    const text = JSON.stringify({ a: ["\\".repeat(1_000_000), '"'.repeat(500_000), ...Array<string>(100_000).fill("x")] })
    const deep = `${"[".repeat(50_000)}1${"]".repeat(50_000)}`
    const started = performance.now()
    expect(twice(text)).toBe(false)
    expect(twice(deep)).toBe(false)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

describe("strict shape", () => {
  it.each<[string, unknown]>([
    ["not an object", []],
    ["another version", raw({ version: 2 })],
    ["a negative revision", raw({ revision: -1 })],
    ["a missing list", without(raw(), "agents")],
    ["an unknown field", raw({ extra: 1 })],
    ["an unknown person field", withPerson({ extra: 1 })],
    ["last_used_at", withIdentity({ last_used_at: "2026-01-02T03:04:05Z" })],
    ["a person named system", withPerson({ id: "system" })],
    ["an unknown person state", withPerson({ state: "gone" })],
    ["a malformed provider", withIdentity({ provider: "Tele Gram" })],
    ["an empty subject", withIdentity({ subject: "" })],
    ["a numeric subject", withIdentity({ subject: 1 })],
    ["a linked identity without linked_by", withIdentity({ origin: "linked" })],
    ["a proved identity with linked_by", withIdentity({ linked_by: "bob" })],
    ["system linking outside the first person", raw({ persons: [person("ada"), person("bob", { identities: [identity("2", { origin: "linked", linked_by: "system" })] })] })],
    ["a day that does not exist", withBinding({ until: "2026-02-30T00:00:00Z" })],
    ["an unreadable date", withBinding({ until: "tomorrow" })],
    ["a date without a zone", withBinding({ until: "2026-02-01T00:00:00" })],
    ["both role and permissions", withBinding({ permissions: ["app.data.read"] })],
    ["neither role nor permissions", withBinding({ role: null })],
    ["an empty permission list", withBinding({ role: null, permissions: [] })],
    ["a wildcard", withBinding({ role: null, permissions: ["*"] })],
    ["a pattern", withBinding({ role: null, permissions: ["app.data.*"] })],
    ["the undeclared permission", withBinding({ role: null, permissions: ["undeclared"] })],
    ["a permission of two parts", withBinding({ role: null, permissions: ["app.read"] })],
    ["an unknown effect", withBinding({ effect: "Deny" })],
    ["a missing given_by", raw({ bindings: [without(binding("b"), "given_by")] })],
    ["an unknown origin", withBinding({ origin: "magic" })],
    ["a channel that is not a list", withBinding({ when: { channel: "telegram" } })],
    ["an empty channel list", withBinding({ when: { channel: [] } })],
    ["an extra key beside not", withBinding({ when: { channel: { not: ["machine"], or: [] } } })],
    ["an identity_origin other than proved", withBinding({ when: { identity_origin: "linked" } })],
    ["an identity linked by self", withIdentity({ origin: "linked", linked_by: "self" })],
    ["malformed hours", withBinding({ when: { hours: "9-10" } })],
    ["a duplicate person", raw({ persons: [person("ada"), person("ada", { identities: [] })] })],
    ["a duplicate binding", raw({ bindings: [binding("b"), binding("b")] })],
    ["one identity on two persons", raw({ persons: [person("ada"), person("bob", { identities: [identity("subject-ada")] })] })],
    ["a role with a wildcard", raw({ roles: [{ ...role, permissions: ["*"] }] })],
    ["a group member that is no person", raw({ groups: [{ ...group, members: ["group://h"] }] })],
    ["an agent without a parent", raw({ agents: [without(agent, "started_by")] })],
    ["a duplicate agent", raw({ agents: [agent, agent] })],
    ["a record of the owner role", raw({ roles: [{ ...role, id: "role://owner", source: "base" }] })],
    ["a custom editor role", raw({ roles: [{ ...role, id: "role://editor" }] })],
    ["an app's viewer role", raw({ roles: [{ ...role, id: "role://viewer", source: "app" }] })],
  ])("refuses %s", (_, value) => {
    expect(registryRead(value).state).toBe("invalid")
  })

  it("holds all five lists in one envelope under one revision", () => {
    const value = raw({ roles: [role], groups: [group], agents: [agent] })
    const result = registryRead(value)
    if (result.state !== "ok") throw new Error(result.state)
    expect(Object.keys(result.registry).sort()).toEqual(["agents", "bindings", "groups", "persons", "revision", "roles", "version"])
  })

  it("accepts roles, groups, agents and a provider not known yet", () => {
    const value = raw({ roles: [role], groups: [group], agents: [agent], persons: [person("ada", { identities: [identity("1", { provider: "new-adapter" })] })] })
    expect(registryRead(value).state).toBe("ok")
  })

  it("accepts a base record of another base role", () => {
    expect(registryRead(raw({ roles: [{ ...role, id: "role://viewer", source: "base" }] })).state).toBe("ok")
  })

  it("accepts system linking on the first person", () => {
    expect(registryRead(withIdentity({ origin: "linked", linked_by: "system" })).state).toBe("ok")
  })

  it("names no value from the file in a reason", () => {
    const result = registryRead(withPerson({ "private-value": "private-value", state: "private-value" }))
    expect(JSON.stringify(result)).not.toContain("private-value")
  })
})

describe("what is not evaluated", () => {
  const persons = personIds({ persons: [person("ada")] })

  it("says which parts of a binding are not evaluated", () => {
    expect(unevaluatedParts(binding("b"), persons)).toEqual([])
    expect(unevaluatedParts(binding("b", { who: "public://all", effect: "deny" }), persons)).toEqual([])
    expect(unevaluatedParts(binding("b", { who: "public://all" }), persons)).toEqual(["who"])
    expect(
      unevaluatedParts(binding("b", { who: "group://g", role: "role://editor", on: "nowhere", when: { hours: "01:00-02:00", secret: 1 } }), persons),
    ).toEqual(["who", "role", "on", "when.hours", "when (unknown key)"])
  })

  it("warns once per binding, without changing a decision", () => {
    const bindings = [
      binding("own"),
      binding("g", { who: "group://private-name", effect: "deny", on: "host/apps/a" }),
      binding("v", { role: "role://viewer", effect: "deny", on: "host/apps/b" }),
      binding("p", { who: "public://all" }),
    ]
    const result = registryRead(raw({ bindings }))
    if (result.state !== "ok") throw new Error(result.state)
    expect(result.warnings).toEqual([
      "binding g: who not evaluated; deny blocks everyone",
      "binding v: role not evaluated; deny applies to every permission",
      "binding p: who not evaluated; allow grants nothing",
    ])
    const ask = (registry: typeof result) =>
      decide({ registry, identity: { provider: "telegram", subject: "subject-ada" }, permission: "app.data.read", resource: "host", context: { now: new Date() }, agent: null })
    expect(ask({ ...result, warnings: [] })).toEqual(ask(result))
    expect(ask(result).allow).toBe(true)
  })

  it("says what an unread deny really does, and that an expired one does nothing", () => {
    const now = new Date("2026-06-15T12:00:00Z")
    const bindings = [
      binding("a", { effect: "deny", on: "nowhere", when: { hours: "01:00-02:00" } }),
      binding("b", { who: "group://g", effect: "deny", until: "2026-06-15T12:00:00Z" }),
      binding("c", { who: "group://g", effect: "deny", until: "2026-06-15T12:00:01Z" }),
    ]
    expect(registryRead(raw({ bindings }), now)).toMatchObject({
      warnings: [
        "binding a: on, when.hours not evaluated; deny applies on every resource, applies whatever its conditions",
        "binding b: who not evaluated; deny expired, no effect",
        "binding c: who not evaluated; deny blocks everyone",
      ],
    })
  })

  it("reads 10,000 bindings over 10,000 persons quickly", () => {
    const persons = Array.from({ length: 10_000 }, (_, n) => person(`p${n}`))
    const bindings = Array.from({ length: 10_000 }, (_, n) => binding(`b${n}`, { who: "user://p9999" }))
    const value = raw({ persons, bindings })
    const started = performance.now()
    expect(registryRead(value).state).toBe("ok")
    expect(performance.now() - started).toBeLessThan(700)
  })
})
