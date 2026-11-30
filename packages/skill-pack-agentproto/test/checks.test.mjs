import { describe, expect, it } from "vitest"
import { applyKnownStale, runChecks } from "./checks.mjs"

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
const run = (skills, over = {}) => runChecks({ ...base, skills, ...over })
const checks = (f) => [...new Set(f.map((x) => x.check))].sort()
const call = (c) => fence("json", JSON.stringify(c))

describe("test B checks", () => {
  it("is green on a clean skill", () => {
    const body = [call({ tool: "widget_send", args: { id: "a", mode: "fast", payload: { k: 1 } } }), fence("bash", "agentproto widget run")].join("\n")
    expect(run([skill("alpha", body)])).toEqual([])
  })

  it("1: name differs from folder, manifest names a missing folder", () => {
    const f = run([skill("alpha", "x", "name: beta\ndescription: d")], { manifestSkills: ["alpha", "ghost"] })
    expect(f.map((x) => x.detail)).toEqual([expect.stringContaining('name "beta"'), expect.stringContaining('"ghost"')])
  })

  it("2: unknown family and a family claimed twice", () => {
    expect(checks(run([skill("alpha", "<!-- tools:nope -->")]))).toEqual([2])
    expect(checks(run([skill("alpha", "<!-- tools:widget -->"), skill("beta", "<!-- tools:widget -->")]))).toEqual([2])
  })

  it("3: a journey family no skill claims", () => {
    const f = run([skill("alpha", "x")], { cliVerbs: { ...base.cliVerbs, journeyFamilies: ["other"] } })
    expect(checks(f)).toEqual([3])
  })

  it("4: a tool({...}) call is refused, not ignored", () => {
    const f = run([skill("alpha", fence("ts", 'widget_send({ id: "a" })'))])
    expect(checks(f)).toEqual([4])
  })

  it("4: a bare JSON naming a tool is refused", () => {
    expect(checks(run([skill("alpha", fence("json", '{"name": "widget_send", "arguments": {"id": "a"}}'))]))).toEqual([4])
  })

  it("5: a deprecated field, an unknown key, a missing required field, a bad enum", () => {
    const d = (args) => run([skill("alpha", call({ tool: "widget_send", args }))]).map((x) => x.detail.split(": ").slice(1).join(": "))
    expect(d({ id: "a", old: "z" })).toEqual(["old: deprecated field"])
    expect(d({ id: "a", nope: 1 })).toEqual(["nope: unknown field"])
    expect(d({})).toEqual(["id: required field missing"])
    expect(d({ id: "a", mode: "warp" })[0]).toContain("not in [fast, slow]")
  })

  it("6: an opaque value must be one the family doc shows", () => {
    const f = run([skill("alpha", call({ tool: "widget_send", args: { id: "a", payload: "something else" } }))])
    expect(checks(f)).toEqual([6])
  })

  it("7: a tool that does not exist, and a renamed name between backticks", () => {
    expect(checks(run([skill("alpha", call({ tool: "ghost_tool", args: {} }))]))).toEqual([7])
    expect(checks(run([skill("alpha", "Use `old_send` here.")]))).toEqual([7])
    expect(run([skill("alpha", "Use `session_id` here.")])).toEqual([])
  })

  it("8: an `agentproto <word>` that is not a verb", () => {
    expect(checks(run([skill("alpha", fence("bash", "agentproto frobnicate --now"))]))).toEqual([8])
    expect(run([skill("alpha", fence("bash", "$ agentproto doctor"))])).toEqual([])
  })

  it("9: a verb removed from cli-verbs.json, and one covered twice", () => {
    expect(checks(run([skill("alpha", "x")], { cliVerbs: { journeyFamilies: [], verbs: {} } }))).toEqual([9])
    const dup = { journeyFamilies: [], verbs: { doctor: { exception: "r" }, widget: { exception: "r" } } }
    expect(checks(run([skill("alpha", "x")], { cliVerbs: dup }))).toEqual([9])
  })

  it("waiting list: a stale entry is reported, a listed failure is tolerated", () => {
    const f = run([skill("alpha", fence("ts", 'widget_send({ id: "a" })'))])
    const listed = { "alpha/SKILL.md": { 4: [f[0].detail] } }
    expect(applyKnownStale(f, listed)).toEqual({ fresh: [], stale: [] })
    expect(applyKnownStale([], listed).stale).toHaveLength(1)
    expect(applyKnownStale(f, {}).fresh).toHaveLength(1)
  })
})
