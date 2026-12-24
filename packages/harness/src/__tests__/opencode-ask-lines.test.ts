import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { readOpencodeConfigs, withOpencodeAskLines } from "../opencode-permission.js"

const parse = (s: string | undefined) => JSON.parse(s ?? "{}")

describe("ask lines in the inline config of an OpenCode session", () => {
  it("no line: the value is returned as it is, byte for byte", () => {
    const prior = '{"model":"x","permission":{"read":"allow"}}'
    expect(withOpencodeAskLines(prior, [], []).env).toBe(prior)
    expect(withOpencodeAskLines(undefined, [], []).env).toBeUndefined()
  })

  it("writes the lines last, keeps the other keys, and puts the key after any earlier one", () => {
    const { env, report } = withOpencodeAskLines('{"model":"x","permission":{"shell":"allow","read":"allow"}}', ["shell", "webfetch"], [])
    expect(Object.keys(parse(env).permission)).toEqual(["read", "shell", "webfetch"])
    expect(parse(env)).toMatchObject({ model: "x", permission: { read: "allow", shell: "ask", webfetch: "ask" } })
    expect(report).toMatchObject({ written: ["shell", "webfetch"], keptDeny: [], unknownKeys: [] })
  })

  it("an operator's deny is never softened, in the inline value or in a file", () => {
    const files = [{ file: "g", value: { permission: { write: "deny", webfetch: { "http://x*": "deny", "*": "allow" } } } }]
    const { env, report } = withOpencodeAskLines('{"permission":{"shell":"deny"}}', ["shell", "write", "webfetch", "edit"], files)
    // `edit` answers as `write` (one family): the file's `write: deny` holds it too.
    expect(parse(env).permission).toEqual({ shell: "deny" })
    expect(report.written).toEqual([])
    expect(report.keptDeny).toEqual(["edit", "shell", "webfetch", "write"])
  })

  it("a star asks everything and puts every deny back after it", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["*"], [{ file: "g", value: { permission: { shell: "deny", read: "allow" } } }])
    expect(Object.entries(parse(env).permission)).toEqual([["*", "ask"], ["shell", "deny"]])
    expect(report.written).toEqual(["*"])
    expect(report.keptDeny).toEqual(["shell"])
  })

  it("a star denied by the operator stays denied", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["*", "shell"], [{ file: "g", value: { permission: "deny" } }])
    expect(parse(env).permission ?? {}).toEqual({})
    expect(report.keptDeny).toEqual(["*", "shell"])
  })

  it("an agent whose own permission would answer after ours gets the line too; a deny of it stays", () => {
    const files = [{ file: "p", value: { agent: { build: { permission: { shell: "allow", write: "deny" } }, plan: { permission: { read: "allow" } } } } }]
    const { env, report } = withOpencodeAskLines(undefined, ["shell", "write"], files)
    expect(parse(env).agent).toEqual({ build: { permission: { shell: "ask" } } })
    expect(report.agents).toEqual(["build"])
  })

  it("an unknown key is not written and is reported", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["skill", "shell"], [])
    expect(parse(env).permission).toEqual({ shell: "ask" })
    expect(report.unknownKeys).toEqual(["skill"])
    expect(withOpencodeAskLines("{}", ["skill"], []).env).toBe("{}")
  })

  it("a config file that is not strict JSON: nothing is written, and the limit names the file", () => {
    const { env, report } = withOpencodeAskLines('{"model":"x"}', ["shell"], [{ file: "opencode.jsonc", unreadable: true }])
    expect(env).toBe('{"model":"x"}')
    expect(report.written).toEqual([])
    expect(report.limit).toEqual({ kind: "config-unreadable", files: ["opencode.jsonc"] })
  })

  it("an inline value that is not a JSON object: nothing is written, and the limit says so", () => {
    const { env, report } = withOpencodeAskLines("{nope", ["shell"], [])
    expect(env).toBe("{nope")
    expect(report.limit).toEqual({ kind: "inline-not-json" })
  })
})

describe("a deny is kept for the whole family of the permission (OpenCode answers `bash` and `shell` as one, `write`, `edit` and `apply_patch` as one)", () => {
  it("the read-only posture's `edit: deny, bash: deny` is not softened by a line on shell or write", () => {
    const prior = '{"permission":{"edit":"deny","bash":"deny"}}'
    const { env, report } = withOpencodeAskLines(prior, ["shell", "write", "webfetch"], [])
    expect(parse(env).permission).toEqual({ edit: "deny", bash: "deny", webfetch: "ask" })
    expect(report.written).toEqual(["webfetch"])
    expect(report.keptDeny).toEqual(["shell", "write"])
  })

  it.each([
    ["an operator's `bash: deny` keeps `shell`", { bash: "deny" }, "shell"],
    ["an operator's `shell: deny` keeps `shell`", { shell: "deny" }, "shell"],
    ["an operator's `edit: deny` keeps `write`", { edit: "deny" }, "write"],
    ["an operator's `apply_patch: deny` keeps `write`", { apply_patch: "deny" }, "write"],
    ["an operator's pattern deny `bash: {\"rm *\": \"deny\"}` keeps `shell`", { bash: { "rm *": "deny" } }, "shell"],
    ["an operator's `write: deny` keeps `edit`", { write: "deny" }, "edit"],
  ])("%s", (_label, permission, key) => {
    const files = [{ file: "g", value: { permission } }]
    const { env, report } = withOpencodeAskLines(undefined, [key], files)
    expect(env).toBeUndefined()
    expect(report.written).toEqual([])
    expect(report.keptDeny).toEqual([key])
  })

  it("a star keeps every deny after it, the family's other member included", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["*"], [{ file: "g", value: { permission: { bash: "deny", apply_patch: "deny" } } }])
    expect(Object.entries(parse(env).permission)).toEqual([["*", "ask"], ["bash", "deny"], ["apply_patch", "deny"]])
    expect(report.keptDeny).toEqual(["apply_patch", "bash"])
  })

  it("the same family rule holds inside an agent's own block", () => {
    const files = [{ file: "p", value: { agent: { build: { permission: { bash: "allow", edit: "deny", write: "allow" } } } } }]
    const { env, report } = withOpencodeAskLines(undefined, ["shell", "write"], files)
    expect(parse(env).agent).toEqual({ build: { permission: { shell: "ask" } } })
    expect(report.agents).toEqual(["build"])
  })

  it("the keys verified for reading and searching are written by their own name, and are not one family", () => {
    const { env, report } = withOpencodeAskLines('{"permission":{"read":"deny"}}', ["read", "glob", "grep", "websearch"], [])
    expect(parse(env).permission).toEqual({ read: "deny", glob: "ask", grep: "ask", websearch: "ask" })
    expect(report.keptDeny).toEqual(["read"])
  })
})

describe("reading the config files as strict JSON", () => {
  it("reads a JSON file, skips a missing or empty one, and marks a commented one unreadable", () => {
    const dir = mkdtempSync(join(tmpdir(), "oc-cfg-"))
    mkdirSync(join(dir, "opencode"), { recursive: true })
    writeFileSync(join(dir, "opencode", "opencode.json"), '{"permission":{"shell":"deny"}}')
    writeFileSync(join(dir, "opencode", "config.json"), "  ")
    writeFileSync(join(dir, "opencode", "opencode.jsonc"), '{\n// a comment\n"permission":{}}')
    const read = readOpencodeConfigs({ globalFiles: ["opencode/config.json", "opencode/opencode.json", "opencode/opencode.jsonc"] }, dir, { XDG_CONFIG_HOME: dir, HOME: dir })
    expect(read.map(r => ("unreadable" in r ? "unreadable" : "ok"))).toEqual(["ok", "unreadable"])
    expect(read[0]).toMatchObject({ value: { permission: { shell: "deny" } } })
  })
})
