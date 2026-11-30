import { describe, expect, it } from "vitest"
import { runChecks, validateValue } from "./checks.mjs"

// Each test proves one check goes red on a synthetic skill set, and that the
// clean baseline is green.
const tools = [
  {
    name: "widget_send",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        mode: { type: "string", enum: ["fast", "slow"] },
        old: { type: "string", description: "Deprecated alias of `id`." },
        payload: { description: "Anything." },
      },
      required: ["id"],
    },
  },
]
const families = [
  {
    family: "widget",
    cliCommands: [{ verb: "widget", command: "agentproto widget run", note: "" }],
    tools: { widget_send: { examples: [{ label: "x", args: { id: "a", payload: { k: 1 } }, outcome: "" }] } },
  },
  { family: "other", cliCommands: [], tools: {} },
]
const fence = (lang, body) => "```" + lang + "\n" + body + "\n```"
const skill = (name, body, fm = `name: ${name}\ndescription: A skill.`) => ({
  skill: name,
  file: `${name}/SKILL.md`,
  text: `---\n${fm}\n---\n\n${body}\n`,
})
const base = {
  manifestSkills: ["alpha"],
  tools,
  families,
  verbs: ["widget", "doctor"],
  cliVerbs: { journeyFamilies: [], verbs: { doctor: { exception: "human only" } } },
  renamed: { old_send: "widget_send" },
}
// Fake zod validator: `payload` must be an object; only its `k` key survives.
const validate = async (_tool, args) => {
  if ("payload" in args) {
    if (typeof args.payload !== "object" || args.payload === null) return { ok: false, error: "payload: expected object" }
    return { ok: true, value: { ...args, payload: "k" in args.payload ? { k: args.payload.k } : {} } }
  }
  return { ok: true, value: args }
}
const run = (skills, over = {}) => runChecks({ ...base, validate, skills, ...over })
const checks = (f) => [...new Set(f.map((x) => x.check))].sort()
const call = (c) => fence("json", JSON.stringify(c))

describe("test B checks", () => {
  it("is green on a clean skill", async () => {
    const body = [call({ tool: "widget_send", args: { id: "a", mode: "fast", payload: { k: 1 } } }), fence("bash", "agentproto widget run")].join("\n")
    expect(await run([skill("alpha", body)])).toEqual([])
  })

  it("1: name differs from folder, manifest names a missing folder", async () => {
    const f = await run([skill("alpha", "x", "name: beta\ndescription: d")], { manifestSkills: ["alpha", "ghost"] })
    expect(f.map((x) => x.detail)).toEqual([expect.stringContaining('name "beta"'), expect.stringContaining('"ghost"')])
  })

  it("2: unknown family and a family claimed twice", async () => {
    expect(checks(await run([skill("alpha", "<!-- tools:nope -->")]))).toEqual([2])
    expect(checks(await run([skill("alpha", "<!-- tools:widget -->"), skill("beta", "<!-- tools:widget -->")]))).toEqual([2])
  })

  it("3: a journey family no skill claims", async () => {
    const f = await run([skill("alpha", "x")], { cliVerbs: { ...base.cliVerbs, journeyFamilies: ["other"] } })
    expect(checks(f)).toEqual([3])
  })

  it("4: a tool({...}) call is refused, not ignored", async () => {
    const f = await run([skill("alpha", fence("ts", 'widget_send({ id: "a" })'))])
    expect(checks(f)).toEqual([4])
  })

  it("4: a bare JSON naming a tool is refused", async () => {
    expect(checks(await run([skill("alpha", fence("json", '{"name": "widget_send", "arguments": {"id": "a"}}'))]))).toEqual([4])
  })

  it("5: a deprecated field, an unknown key, a missing required field, a bad enum", async () => {
    const d = async (args) => (await run([skill("alpha", call({ tool: "widget_send", args }))])).map((x) => x.detail.split(": ").slice(1).join(": "))
    expect(await d({ id: "a", old: "z" })).toEqual(["old: deprecated field"])
    expect(await d({ id: "a", nope: 1 })).toEqual(["nope: unknown field"])
    expect(await d({})).toEqual(["id: required field missing"])
    expect((await d({ id: "a", mode: "warp" }))[0]).toContain("not in [fast, slow]")
  })

  it("6: an opaque value the zod schema rejects, and a key it strips", async () => {
    const bad = await run([skill("alpha", call({ tool: "widget_send", args: { id: "a", payload: "x" } }))])
    expect(checks(bad)).toEqual([6])
    expect(bad[0].detail).toContain("rejected by the zod schema")
    const stripped = await run([skill("alpha", call({ tool: "widget_send", args: { id: "a", payload: { k: 1, bogus: 2 } } }))])
    expect(stripped.map((x) => x.detail)).toEqual(["widget_send: payload.bogus: silently stripped by the zod schema"])
  })

  it("6: a valid opaque value passes without a family doc example", async () => {
    expect(await run([skill("alpha", call({ tool: "widget_send", args: { id: "a", payload: { k: "anything" } } }))])).toEqual([])
  })

  it("6: a validator that throws is a check-6 failure, a missing validator throws", async () => {
    const boom = async () => { throw new Error("boom") }
    const f = await run([skill("alpha", call({ tool: "widget_send", args: { id: "a" } }))], { validate: boom })
    expect(f.map((x) => x.detail)).toEqual(["widget_send: zod validation threw: boom"])
    await expect(run([skill("alpha", "x")], { validate: undefined })).rejects.toThrow(/validate/)
  })

  it("7: a tool that does not exist, and a renamed name between backticks", async () => {
    expect(checks(await run([skill("alpha", call({ tool: "ghost_tool", args: {} }))]))).toEqual([7])
    expect(checks(await run([skill("alpha", "Use `old_send` here.")]))).toEqual([7])
    expect(await run([skill("alpha", "Use `session_id` here.")])).toEqual([])
  })

  it("8: an `agentproto <word>` that is not a verb", async () => {
    expect(checks(await run([skill("alpha", fence("bash", "agentproto frobnicate --now"))]))).toEqual([8])
    expect(await run([skill("alpha", fence("bash", "$ agentproto doctor"))])).toEqual([])
  })

  it("9: a verb removed from cli-verbs.json, and one covered twice", async () => {
    expect(checks(await run([skill("alpha", "x")], { cliVerbs: { journeyFamilies: [], verbs: {} } }))).toEqual([9])
    const dup = { journeyFamilies: [], verbs: { doctor: { exception: "r" }, widget: { exception: "r" } } }
    expect(checks(await run([skill("alpha", "x")], { cliVerbs: dup }))).toEqual([9])
  })

  it("9: an unsafe cli-verbs.json key is a clean check-9 failure, not a RegExp error", async () => {
    const bad = { journeyFamilies: [], verbs: { doctor: { exception: "r" }, "a(b": { skill: "alpha" } } }
    const f = await run([skill("alpha", "x")], { cliVerbs: bad })
    expect(f.filter((x) => x.detail.includes('"a(b"')).map((x) => x.check)).toEqual([9])
  })
})

describe("validateValue schema keywords", () => {
  const kinds = (v, schema) => validateValue(v, schema, "", schema).map((e) => `${e.kind}:${e.path}`)
  const pick = {
    type: "object",
    properties: { action: { type: "string" } },
    oneOf: [
      { type: "object", properties: { action: { const: "a" }, x: { type: "string" } }, required: ["action", "x"] },
      { type: "object", properties: { action: { const: "b" }, y: { type: "number" } }, required: ["action", "y"] },
    ],
  }

  it("oneOf: the branch is chosen by const, so the right errors are reported", () => {
    expect(kinds({ action: "a", x: "s" }, pick)).toEqual([])
    expect(kinds({ action: "b", y: 1 }, pick)).toEqual([])
    expect(kinds({ action: "b" }, pick)).toEqual(["required:y"])
  })

  it("anyOf: const picks the branch even when a wrong branch has fewer errors", () => {
    const schema = {
      anyOf: [
        { type: "object", properties: { kind: { const: "a" } }, required: ["kind"] },
        { type: "object", properties: { kind: { const: "b" }, n: { type: "number" }, m: { type: "number" } }, required: ["kind", "n", "m"] },
      ],
    }
    expect(kinds({ kind: "b", n: 1 }, schema)).toEqual(["required:m"])
  })

  it("allOf: every part applies", () => {
    const schema = {
      allOf: [
        { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
        { type: "object", properties: { b: { type: "string" } }, required: ["b"] },
      ],
    }
    expect(kinds({ a: "x" }, schema)).toContain("required:b")
    expect(kinds({ a: "x", b: "y" }, schema).filter((k) => k.startsWith("required"))).toEqual([])
  })

  it("$ref: resolved against the root definitions", () => {
    const schema = {
      type: "object",
      properties: { mode: { $ref: "#/definitions/Mode" } },
      definitions: { Mode: { type: "string", enum: ["fast", "slow"] } },
    }
    expect(kinds({ mode: "fast" }, schema)).toEqual([])
    expect(kinds({ mode: "nope" }, schema)).toEqual(["enum:mode"])
    expect(kinds({ mode: "fast" }, { ...schema, properties: { mode: { $ref: "#/definitions/Gone" } } })).toEqual(["type:mode"])
  })

  it("additionalProperties: true or a schema allows extra keys, absent or false does not", () => {
    const base = { type: "object", properties: { a: { type: "string" } } }
    expect(kinds({ a: "x", z: 1 }, base)).toEqual(["unknown-key:z"])
    expect(kinds({ a: "x", z: 1 }, { ...base, additionalProperties: false })).toEqual(["unknown-key:z"])
    expect(kinds({ a: "x", z: 1 }, { ...base, additionalProperties: true })).toEqual([])
    expect(kinds({ a: "x", z: 1 }, { ...base, additionalProperties: { type: "number" } })).toEqual([])
    expect(kinds({ a: "x", z: "s" }, { ...base, additionalProperties: { type: "number" } })).toEqual(["type:z"])
  })
})
