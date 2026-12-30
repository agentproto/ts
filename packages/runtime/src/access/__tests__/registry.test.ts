import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { decide } from "../decide.js"
import { unevaluatedParts } from "../evaluated.js"
import { INVALID_MESSAGE, MAX_REGISTRY_BYTES, MISSING_MESSAGE, accessRegistryPath, readAccessRegistry, registryRead } from "../read.js"
import { binding, identity, person, raw } from "./fixtures.js"

const posix = process.platform !== "win32"
let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "access-"))
  vi.stubEnv("AGENTPROTO_HOME", home)
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const accessDir = () => mkdirSync(join(home, "access"), { recursive: true })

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

  it.runIf(posix)("reads an `access` that is not a directory, or a file it may not open, as invalid", async () => {
    writeFileSync(join(home, "access"), "")
    expect((await readAccessRegistry()).state).toBe("invalid")
    rmSync(join(home, "access"))
    write(raw(), 0o000)
    // Root opens it anyway.
    if (process.getuid!() !== 0) expect((await readAccessRegistry()).state).toBe("invalid")
  })

  it.each([
    ["not JSON", "{"],
    ["too large", " ".repeat(MAX_REGISTRY_BYTES + 1)],
  ])("refuses a file that is %s", async (_, content) => {
    write(content)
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
    const spy = vi.spyOn(process as NodeJS.Process & { getuid: () => number }, "getuid").mockReturnValue(uid + 1)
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
    ["malformed hours", withBinding({ when: { hours: "9-10" } })],
    ["a duplicate person", raw({ persons: [person("ada"), person("ada", { identities: [] })] })],
    ["a duplicate binding", raw({ bindings: [binding("b"), binding("b")] })],
    ["one identity on two persons", raw({ persons: [person("ada"), person("bob", { identities: [identity("subject-ada")] })] })],
    ["a role with a wildcard", raw({ roles: [{ ...role, permissions: ["*"] }] })],
    ["a group member that is no person", raw({ groups: [{ ...group, members: ["group://h"] }] })],
    ["an agent without a parent", raw({ agents: [without(agent, "started_by")] })],
    ["a duplicate agent", raw({ agents: [agent, agent] })],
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

  it("accepts system linking on the first person", () => {
    expect(registryRead(withIdentity({ origin: "linked", linked_by: "system" })).state).toBe("ok")
  })

  it("names no value from the file in a reason", () => {
    const result = registryRead(withPerson({ "private-value": "private-value", state: "private-value" }))
    expect(JSON.stringify(result)).not.toContain("private-value")
  })
})

describe("what is not evaluated", () => {
  const persons = [person("ada")]

  it("says which parts of a binding are not evaluated", () => {
    expect(unevaluatedParts(binding("b"), { persons })).toEqual([])
    expect(unevaluatedParts(binding("b", { who: "public://all", effect: "deny" }), { persons })).toEqual([])
    expect(unevaluatedParts(binding("b", { who: "public://all" }), { persons })).toEqual(["who"])
    expect(
      unevaluatedParts(binding("b", { who: "group://g", role: "role://editor", on: "nowhere", when: { hours: "01:00-02:00", secret: 1 } }), { persons }),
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
      "binding v: role not evaluated; deny read as matching",
      "binding p: who not evaluated; allow grants nothing",
    ])
    const ask = (registry: typeof result) =>
      decide({ registry, identity: { provider: "telegram", subject: "subject-ada" }, permission: "app.data.read", resource: "host", context: { now: new Date() } })
    expect(ask({ ...result, warnings: [] })).toEqual(ask(result))
    expect(ask(result).allow).toBe(true)
  })
})
