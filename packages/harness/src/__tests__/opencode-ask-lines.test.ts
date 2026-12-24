import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { readOpencodeConfigs, withOpencodeAskLines as withLines, type OpencodeConfigRead } from "../opencode-permission.js"
import { userConfigFiles } from "../small-model.js"

const parse = (s: string | undefined) => JSON.parse(s ?? "{}")
/** The mechanics of the layers, with no built-in agent in play (the built-in agents have their own file). */
const withOpencodeAskLines = (prior: string | undefined, keys: readonly string[], files: readonly OpencodeConfigRead[]) => withLines(prior, keys, files, { agents: {} })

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
    const files = [{ file: "g", value: { permission: { write: "deny", webfetch: { "*": "allow", "http://x*": "deny" } } } }]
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
    expect(report.agentLines).toEqual({ build: ["shell"] })
  })

  it("an agent block that allows what the config level denies: no line, the key is covered, not refused", () => {
    const files = [{ file: "p", value: { permission: { shell: "deny" }, agent: { build: { permission: { shell: "allow" } } } } }]
    const { env, report } = withOpencodeAskLines(undefined, ["shell"], files)
    expect(env).toBeUndefined()
    expect(report.agentLines).toEqual({})
    expect(report.keptDeny).toEqual(["shell"])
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
    // The last key that matches wins inside the block: `edit: deny` then `write: allow` allows, so `write` may ask.
    expect(parse(env).agent).toEqual({ build: { permission: { shell: "ask", write: "ask" } } })
    expect(report.agents).toEqual(["build"])
  })

  it("the keys verified for reading and searching are written by their own name, and are not one family", () => {
    const { env, report } = withOpencodeAskLines('{"permission":{"read":"deny"}}', ["read", "glob", "grep", "websearch"], [])
    expect(parse(env).permission).toEqual({ read: "deny", glob: "ask", grep: "ask", websearch: "ask" })
    expect(report.keptDeny).toEqual(["read"])
  })
})

describe("which written lines raise a question the harness would not have asked (releasable)", () => {
  const rel = (prior: string | undefined, keys: string[], files: Parameters<typeof withOpencodeAskLines>[2] = []) => withOpencodeAskLines(prior, keys, files).report.releasable

  it("no prior value, or a plain allow: releasable; read is never", () => {
    expect(rel(undefined, ["shell", "webfetch", "read"])).toEqual(["shell", "webfetch"])
    expect(rel('{"permission":{"shell":"allow"}}', ["shell"])).toEqual(["shell"])
  })

  it("a prior ask or pattern on the key's family, or on a star, is not releasable", () => {
    expect(rel('{"permission":{"bash":"ask"}}', ["shell"])).toEqual([])
    expect(rel('{"permission":{"shell":{"git *":"ask"}}}', ["shell"])).toEqual([])
    expect(rel('{"permission":{"*":"ask"}}', ["webfetch"])).toEqual([])
    expect(rel(undefined, ["write"], [{ file: "f", value: { permission: { edit: "ask" } } }])).toEqual([])
  })

  it("a prior ask in an agent's own block is not releasable, a quiet agent is", () => {
    expect(rel('{"agent":{"build":{"permission":{"shell":"ask"}}}}', ["shell"])).toEqual([])
    expect(rel('{"agent":{"build":{"permission":{"shell":"allow"}}}}', ["shell"])).toEqual(["shell"])
  })

  it("a prior value that is not plainly allow is not releasable, and a written star releases nothing", () => {
    expect(rel('{"permission":{"webfetch":"maybe"}}', ["webfetch"])).toEqual([])
    expect(rel(undefined, ["*", "shell"])).toEqual([])
  })

  it("a prior ask by a glob key, by `*` in a layer, or covered by a layer that does not apply it, keeps the question held", () => {
    expect(rel('{"permission":{"sh*":"ask"}}', ["shell"])).toEqual([])
    expect(rel(undefined, ["shell"], [{ file: "f", value: { permission: { "*": "ask" } } }, { file: "g", value: { permission: { shell: "allow" } } }])).toEqual([])
    expect(rel('{"permission":{"shell":{"ls *":"allow"}}}', ["shell"])).toEqual([])
  })

  it("a key kept by a deny is not written, so not releasable", () => {
    expect(rel('{"permission":{"shell":"deny"}}', ["shell", "glob"])).toEqual(["glob"])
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

describe("the order of the config files, and a deny seen in any layer", () => {
  const f = (file: string, permission: unknown) => ({ file, value: { permission } })
  const inline = (permission: unknown) => JSON.stringify({ permission })

  it("a deny in one layer holds the key even when another layer covers it, in either order; the report says it is covered, not refused", () => {
    const far = f("far", { shell: "deny" })
    const near = f("near", { shell: "allow" })
    for (const files of [[far, near], [near, far]]) {
      const { env, report } = withOpencodeAskLines(undefined, ["shell"], files)
      expect(env).toBeUndefined()
      expect(report.written).toEqual([])
      expect(report.keptDeny.concat(report.coveredDeny)).toEqual(["shell"])
    }
    expect(withOpencodeAskLines(undefined, ["shell"], [far, near]).report.coveredDeny).toEqual(["shell"])
    expect(withOpencodeAskLines(undefined, ["shell"], [near, far]).report.keptDeny).toEqual(["shell"])
  })

  it("inside a layer the last key that matches wins, a star included: `bash: allow` then `*: deny` denies, `*: deny` then `bash: allow` does not", () => {
    expect(withOpencodeAskLines(inline({ bash: "allow", "*": "deny" }), ["shell"], []).report).toMatchObject({ written: [], keptDeny: ["shell"] })
    const open = withOpencodeAskLines(inline({ "*": "deny", bash: "allow" }), ["shell"], [])
    expect(open.report.written).toEqual(["shell"])
    expect(parse(open.env).permission).toEqual({ "*": "deny", bash: "allow", shell: "ask" })
  })

  it("between a file and the inline value the layers read as one list: a named allow of the file, then `*: deny` inline, denies", () => {
    const file = f("file", { bash: "allow" })
    expect(withOpencodeAskLines(inline({ "*": "deny" }), ["shell"], [file]).report).toMatchObject({ written: [], keptDeny: ["shell"] })
  })

  it("a deny by `*` in one file and a named allow in a stronger file: no line, and the report says covered, not refused", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["shell"], [f("file", { "*": "deny" }), f("file2", { bash: "allow" })])
    expect(report.written).toEqual([])
    expect(report.keptDeny).toEqual([])
    expect(report.coveredDeny).toEqual(["shell"])
    expect(env).toBeUndefined()
  })

  it("the inline value decides alone when its own entries start the list again: a posture that allows everything wins over a file's deny", () => {
    const { env, report } = withOpencodeAskLines(inline({ "*": "allow", bash: "allow" }), ["shell"], [f("file", { bash: "deny" })])
    expect(report.written).toEqual(["shell"])
    expect(report.coveredDeny).toEqual([])
    expect(parse(env).permission.shell).toBe("ask")
  })

  it("an agent's key against the config level, in the same order", () => {
    const files = [f("g", { "*": "deny" })]
    const withAgent = JSON.stringify({ agent: { build: { permission: { bash: "allow" } } } })
    const { report } = withOpencodeAskLines(withAgent, ["shell"], files)
    expect(report.keptDeny).toEqual(["shell"])
    expect(report.agentLines).toEqual({})
    expect(report.coveredDeny).toEqual(["shell"])
  })

  it("a star keeps the effective value of a key one layer denies and another covers: never a deny the harness would not apply", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["*"], [f("far", { shell: "deny", read: "deny" }), f("near", { shell: "allow" })])
    const perm = parse(env).permission
    expect(perm.shell).toBe("ask")
    expect(perm.read).toBe("deny")
    expect(Object.keys(perm).indexOf("*")).toBeLessThan(Object.keys(perm).indexOf("shell"))
    expect(report.keptDeny).toEqual(["read"])
    expect(report.coveredDeny).toEqual(["shell"])
  })

  it("the files are folded from the global config up to the working directory: the nearest one is read last", () => {
    const root = mkdtempSync(join(tmpdir(), "oc-order-"))
    const cwd = join(root, "proj", "sub")
    mkdirSync(cwd, { recursive: true })
    mkdirSync(join(root, "xdg", "opencode"), { recursive: true })
    writeFileSync(join(root, "xdg", "opencode", "opencode.json"), '{"permission":{"shell":"global"}}')
    writeFileSync(join(root, "proj", "opencode.json"), '{"permission":{"shell":"parent"}}')
    writeFileSync(join(cwd, "opencode.json"), '{"permission":{"shell":"cwd"}}')
    const read = readOpencodeConfigs({ globalFiles: ["opencode/opencode.json"], projectFiles: ["opencode.json"] }, cwd, { XDG_CONFIG_HOME: join(root, "xdg"), HOME: join(root, "home") })
    const order = read.flatMap(r => ("value" in r ? [(r.value.permission as { shell: string }).shell] : []))
    expect(order).toEqual(["global", "parent", "cwd"])
  })
})

describe("an effective value is written for a key a layer denies: never the raw last value", () => {
  const f = (file: string, permission: unknown) => ({ file, value: { permission } })

  it("A: a file denies bash, a nearer file allows by `*`, a rule on every tool: bash is written as allowed, not denied", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["*"], [f("far", { bash: "deny" }), f("near", { "*": "allow" })])
    expect(parse(env).permission).toEqual({ "*": "ask", bash: "ask" })
    expect(report.coveredDeny).toEqual(["bash"])
    expect(report.keptDeny).toEqual([])
  })

  it("B: the family takes one value: `shell: allow, bash: deny` then `shell: allow` is allowed for both names", () => {
    const { env } = withOpencodeAskLines(undefined, ["*"], [f("a", { shell: "allow", bash: "deny" }), f("b", { shell: "allow" })])
    expect(parse(env).permission).toEqual({ "*": "ask", shell: "ask", bash: "ask" })
  })

  it("C: a deny in a pattern under bash is not softened by a shell line: the key is kept, the report says so", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["shell"], [f("a", { bash: { "zzcible *": "deny" }, shell: { "ls *": "allow" } })])
    expect(env).toBeUndefined()
    expect(report.written).toEqual([])
    expect(report.keptDeny).toEqual(["shell"])
  })

  it("D: patterns of two layers are one list: the deny of the first stays after a star line, with the allow of the second", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["*"], [f("a", { bash: { "zzcible *": "deny" } }), f("b", { bash: { "ls *": "allow" } })])
    expect(parse(env).permission).toEqual({ "*": "ask", bash: { "zzcible *": "deny", "ls *": "ask" } })
    expect(report.keptDeny).toEqual(["bash"])
  })

  it("E: a bypass posture inline (`*` and bash allowed) decides alone over a file's bash deny: the line is written", () => {
    const { env, report } = withOpencodeAskLines('{"permission":{"*":"allow","bash":"allow"}}', ["shell"], [f("file", { bash: "deny" })])
    expect(report.written).toEqual(["shell"])
    expect(parse(env).permission.shell).toBe("ask")
  })
})

describe("crossing layers: a deny that holds is never softened, a tool that is not refused never becomes refused", () => {
  // An independent reading of OpenCode's rule list: entries that speak about the tool (its name, or a glob that matches it), in order, layer after layer, a
  // key a later layer sets again going last; a simple value or a pattern `*` starts again, another pattern is put back last. Refused when a deny is left.
  const canon = (tool: string): string[] => (tool === "shell" || tool === "bash" ? ["shell", "bash"] : [tool])
  const matches = (key: string, tool: string): boolean => {
    if (key === "*") return true
    if (canon(tool).includes(key)) return true
    if (!/[*?]/.test(key)) return false
    const re = new RegExp("^" + key.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$")
    return re.test(tool === "bash" ? "shell" : tool)
  }
  function refused(blocks: Array<Record<string, unknown>>, tool: string): boolean {
    let list: Array<[string, unknown]> = []
    for (const b of blocks) {
      for (const [k, v] of Object.entries(b)) {
        if (!matches(k, tool)) continue
        if (typeof v === "string") { list = [["*", v]]; continue }
        for (const [pat, act] of Object.entries(v as Record<string, unknown>)) {
          if (pat === "*") { list = [["*", act]]; continue }
          list = list.filter(([p]) => p !== pat)
          list.push([pat, act])
        }
      }
    }
    return list.some(([, a]) => a === "deny")
  }
  const values: unknown[] = [undefined, "deny", "allow", "ask", { "zzcible *": "deny" }, { "ls *": "allow" }, { "*": "allow", "zzcible *": "deny" }]
  const keys = ["shell", "*", "sh*", "srv_*", "srv_x"]
  const all: Array<Record<string, unknown>> = []
  const walk = (i: number, blk: Record<string, unknown>): void => {
    if (i === keys.length) { all.push(blk); return }
    // A glob key only takes simple values here: OpenCode merges the pattern values of one key across layers, and how a pattern value of a glob key
    // interleaves with another key's entry was not measured (the reading kept is the cautious one: the deny stays).
    for (const v of values) if (!(/[*?]/.test(keys[i]!) && keys[i] !== "*" && typeof v === "object" && v !== null)) walk(i + 1, v === undefined ? blk : { ...blk, [keys[i]!]: v })
  }
  walk(0, {})
  // A deterministic sample that still crosses every value of every key.
  const sample = all.filter((_, i) => i % 211 === 0 || i % 337 === 0)

  it.each([[["shell"]], [["*"]], [["shell", "write"]]])("lines %j over a file and the inline value", { timeout: 120_000 }, lines => {
    let checked = 0
    for (const file of sample) for (const inl of sample) {
      const files = [{ file: "f", value: { permission: file } }]
      const { env } = withOpencodeAskLines(JSON.stringify({ permission: inl }), lines, files)
      const after = [file, (parse(env).permission ?? {}) as Record<string, unknown>]
      for (const tool of ["shell", "bash", "write", "srv_x", "srv_y"]) {
        const was = refused([file, inl], tool)
        const now = refused(after, tool)
        if (was !== now) throw new Error(`${JSON.stringify({ file, inl, lines, tool, was, now, out: parse(env).permission })}`)
        checked++
      }
    }
    expect(checked).toBeGreaterThan(5000)
  })
})

describe("a permission key is read as a glob (measured: sh*, ?hell and *ell deny shell, ba* does not)", () => {
  const f = (file: string, permission: unknown) => ({ file, value: { permission } })

  it("a glob key that denies the tool holds its line, in a file or inline", () => {
    expect(withOpencodeAskLines(undefined, ["shell"], [f("a", { "sh*": "deny" })]).report).toMatchObject({ written: [], keptDeny: ["shell"] })
    expect(withOpencodeAskLines(JSON.stringify({ permission: { "?hell": "deny" } }), ["shell"], []).report.keptDeny).toEqual(["shell"])
    // `ba*` matched the alias only: it does not speak about shell
    expect(withOpencodeAskLines(undefined, ["shell"], [f("a", { "ba*": "deny" })]).report.written).toEqual(["shell"])
  })

  it("a denied glob followed by an allow of a simple key it covers: after a star line the allow is put back after it", () => {
    const { env, report } = withOpencodeAskLines(undefined, ["*"], [f("a", { "srv_*": "deny", srv_x: "allow" })])
    expect(Object.entries(parse(env).permission)).toEqual([["*", "ask"], ["srv_*", "deny"], ["srv_x", "ask"]])
    expect(report.keptDeny).toEqual(["srv_*"])
    expect(report.coveredDeny).toEqual(["srv_x"])
  })

  it("two globs are taken to overlap: the later one keeps its value after the first", () => {
    const { env } = withOpencodeAskLines(undefined, ["*"], [f("a", { "s*": "allow", "srv_*": "deny", "sx*": "allow" })])
    expect(Object.entries(parse(env).permission)).toEqual([["*", "ask"], ["srv_*", "deny"], ["sx*", "ask"]])
  })
})

describe("two global files whose order is not known", () => {
  const g = (file: string, permission: unknown, agent?: unknown) => ({ file, value: { permission, ...(agent ? { agent } : {}) }, global: true as const })
  const limited = (keys: string[], files: ReturnType<typeof g>[]) => withOpencodeAskLines(undefined, keys, files).report.limit

  it("with a star line, a key both files speak about is enough: no line, and the limit says so", () => {
    expect(limited(["*"], [g("a", { bash: "deny" }), g("b", { bash: "allow" })])).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
    expect(limited(["*"], [g("a", { bash: "deny" }), g("b", { read: "allow" })])).toBeUndefined()
  })

  it("an agent block of each file counts", () => {
    const agent = (p: unknown) => ({ build: { permission: p } })
    expect(limited(["shell"], [g("a", {}, agent({ bash: "deny" })), g("b", {}, agent({ shell: "allow" }))])).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
  })

  it("a simple value (`\"permission\": \"deny\"`) is a `*` entry, at the config level and in an agent block", () => {
    const simple = (file: string, permission: unknown, agent?: unknown) => ({ file, value: { permission, ...(agent ? { agent } : {}) }, global: true as const })
    expect(limited(["shell"], [simple("a", "deny"), simple("b", { shell: "allow" })])).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
    expect(limited(["shell"], [simple("a", undefined, { build: { permission: "deny" } }), simple("b", { shell: "allow" })])).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
  })

  it("a glob key counts as speaking about the tool", () => {
    expect(limited(["shell"], [g("a", { "sh*": "deny" }), g("b", { shell: "allow" })])).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
    expect(limited(["*"], [g("a", { "srv_*": "deny" }), g("b", { srv_x: "allow" })])).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
  })
})

describe("the places of the config files, in the order measured on OpenCode 2.6.7", () => {
  const decl = { globalFiles: ["opencode/config.json", "opencode/opencode.json", "opencode/opencode.jsonc"], fileEnv: ["OPENCODE_CONFIG"], dirEnv: ["OPENCODE_CONFIG_DIR"], projectFiles: ["opencode.json", "opencode.jsonc"], dirFiles: [".opencode/opencode.json", ".opencode/opencode.jsonc"] }
  const rel = (list: string[], root: string): string[] => list.map(f => f.replace(root, ""))

  it("global, then the config dir, then OPENCODE_CONFIG, then every project file far to near, then every .opencode far to near", () => {
    const list = userConfigFiles(decl, "/r/proj/sub", { HOME: "/h", XDG_CONFIG_HOME: "/x", OPENCODE_CONFIG: "/e/file.json", OPENCODE_CONFIG_DIR: "/d" })
    const at = (f: string): number => list.indexOf(f)
    const order = ["/x/opencode/opencode.json", "/d/opencode.json", "/d/opencode.jsonc", "/e/file.json", "/r/opencode.json", "/r/proj/opencode.json", "/r/proj/sub/opencode.json", "/r/proj/sub/opencode.jsonc", "/r/.opencode/opencode.json", "/r/proj/.opencode/opencode.json", "/r/proj/sub/.opencode/opencode.json", "/r/proj/sub/.opencode/opencode.jsonc"]
    expect(order.map(at).every(i => i >= 0)).toBe(true)
    expect(order.map(at)).toEqual([...order.map(at)].sort((a, b) => a - b))
    // json before jsonc in one place, and the config dir under its own name (not only under .opencode)
    expect(at("/r/proj/sub/opencode.json")).toBeLessThan(at("/r/proj/sub/opencode.jsonc"))
  })

  it("a HOME that is an ancestor of the working directory keeps its place as an ancestor, not the lowest one", () => {
    const list = userConfigFiles(decl, "/h/p/work", { HOME: "/h", XDG_CONFIG_HOME: "/x" })
    expect(list.indexOf("/h/opencode.json")).toBeLessThan(list.indexOf("/h/p/opencode.json"))
    expect(list.indexOf("/h/p/opencode.json")).toBeLessThan(list.indexOf("/h/p/work/opencode.json"))
    // once in the list, at the place of an ancestor (after the global files, before the nearer directories)
    expect(rel(list, "").filter(f => f === "/h/opencode.json")).toHaveLength(1)
    expect(list.indexOf("/h/opencode.json")).toBeGreaterThan(list.indexOf("/x/opencode/opencode.json"))
  })

  it("a HOME that is not an ancestor is read first of the project files", () => {
    const list = userConfigFiles(decl, "/r/p", { HOME: "/h", XDG_CONFIG_HOME: "/x" })
    expect(list.indexOf("/h/opencode.json")).toBeLessThan(list.indexOf("/r/opencode.json"))
  })

  it("two global files that carry a permission for the family: no line is written, and the limit names them", () => {
    const g = (file: string, permission: unknown) => ({ file, value: { permission }, global: true as const })
    const { env, report } = withOpencodeAskLines(undefined, ["shell"], [g("a", { bash: "deny" }), g("b", { shell: "allow" })])
    expect(env).toBeUndefined()
    expect(report.written).toEqual([])
    expect(report.limit).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
    // one global file, or two that do not carry the family: the line is written
    expect(withOpencodeAskLines(undefined, ["shell"], [g("a", { bash: "allow" })]).report.written).toEqual(["shell"])
    expect(withOpencodeAskLines(undefined, ["shell"], [g("a", { bash: "allow" }), g("b", { read: "deny" })]).report.written).toEqual(["shell"])
  })
})

describe("one matching function for the global files and for a key: aliases, globs and families meet the same way", () => {
  const g = (file: string, permission: unknown) => ({ file, value: { permission }, global: true as const })
  const limited = (keys: string[], files: ReturnType<typeof g>[]) => withOpencodeAskLines(undefined, keys, files).report.limit

  it.each([
    ["bash", "shell"], ["shell", "bash"], ["write", "edit"], ["edit", "apply_patch"], ["apply_patch", "write"], ["sh*", "bash"], ["w*", "edit"], ["bash", "sh*"], ["edit", "w*"],
  ])("under a star line, two global files that carry %s and %s leave an order that is not known: no line is written", (a, b) => {
    expect(limited(["*"], [g("a", { [a]: "deny" }), g("b", { [b]: "allow" })])).toEqual({ kind: "config-order-unknown", files: ["a", "b"] })
  })

  it("two global files about unrelated tools do not", () => {
    expect(limited(["*"], [g("a", { bash: "deny" }), g("b", { webfetch: "allow" })])).toBeUndefined()
    expect(limited(["*"], [g("a", { "ba*": "deny" }), g("b", { shell: "allow" })])).toBeUndefined()
  })

  it("a denied glob that meets an alias: the later allow of the alias is put back after the glob", () => {
    const one = (permission: unknown) => withOpencodeAskLines(undefined, ["*"], [{ file: "a", value: { permission } }])
    expect(Object.entries(parse(one({ "sh*": "deny", bash: "ask" }).env).permission)).toEqual([["*", "ask"], ["sh*", "deny"], ["bash", "ask"]])
    expect(Object.entries(parse(one({ "w*": "deny", edit: "ask" }).env).permission)).toEqual([["*", "ask"], ["w*", "deny"], ["edit", "ask"]])
    expect(Object.entries(parse(one({ "w*": "deny", apply_patch: "ask" }).env).permission)).toEqual([["*", "ask"], ["w*", "deny"], ["apply_patch", "ask"]])
  })
})

describe("crossing aliases and the two orders of two global files", () => {
  // The cases are synchronous and heavy: yield to the event loop after each one, or vitest's worker messaging times out ("Timeout calling onTaskUpdate").
  afterEach(() => new Promise<void>(r => setImmediate(r)))

  const canon = (tool: string): string[] => (tool === "shell" || tool === "bash" ? ["shell", "bash"] : ["write", "edit", "apply_patch"].includes(tool) ? ["write", "edit", "apply_patch"] : [tool])
  const matches = (key: string, tool: string): boolean => {
    if (key === "*" || canon(tool).includes(key)) return true
    if (!/[*?]/.test(key)) return false
    const re = new RegExp("^" + key.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$")
    return (tool === "bash" ? ["shell"] : canon(tool)).some(n => re.test(n))
  }
  type B = Record<string, unknown>
  function refused(blocks: B[], tool: string): boolean {
    let list: Array<[string, unknown]> = []
    for (const b of blocks) for (const [k, v] of Object.entries(b)) {
      if (!matches(k, tool)) continue
      if (typeof v === "string") { list = [["*", v]]; continue }
      for (const [pat, act] of Object.entries(v as B)) { if (pat === "*") { list = [["*", act]]; continue } list = list.filter(([p]) => p !== pat); list.push([pat, act]) }
    }
    return list.some(([, a]) => a === "deny")
  }
  const keys = ["bash", "shell", "edit", "apply_patch", "*", "sh*", "w*"]
  const values: unknown[] = [undefined, "deny", "allow", "ask", { "zzcible *": "deny" }]
  const all: B[] = []
  const walk = (i: number, blk: B): void => {
    if (i === keys.length) { all.push(blk); return }
    for (const v of values) if (!(/[*?]/.test(keys[i]!) && keys[i] !== "*" && typeof v === "object" && v !== null)) walk(i + 1, v === undefined ? blk : { ...blk, [keys[i]!]: v })
  }
  walk(0, {})
  const sample = all.filter((_, i) => i % 601 === 0)

  it.each([[["shell"]], [["*"]], [["write", "shell"]], [["edit"]]])("lines %j over two global files, whichever the real order, and the inline value", { timeout: 120_000 }, lines => {
    let checked = 0
    for (const a of sample) for (const b of sample) for (const inl of [{}, ...sample.filter((_, i) => i % 7 === 0)]) {
      const files = [{ file: "a", value: { permission: a }, global: true as const }, { file: "b", value: { permission: b }, global: true as const }]
      const { env } = withOpencodeAskLines(JSON.stringify({ permission: inl }), lines, files)
      const out = (parse(env).permission ?? {}) as B
      for (const order of [[a, b], [b, a]]) for (const tool of ["shell", "bash", "write", "edit", "apply_patch"]) {
        const was = refused([...order, inl], tool)
        const now = refused([...order, out], tool)
        if (was !== now) throw new Error(JSON.stringify({ a, b, inl, lines, tool, was, now, out }))
        checked++
      }
    }
    expect(checked).toBeGreaterThan(5000)
  })
})
