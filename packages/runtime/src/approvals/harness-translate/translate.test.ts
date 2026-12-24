import { describe, expect, it } from "vitest"
import { parseRulesBlock } from "../rules/parse.js"
import { resolvePolicy } from "../rules/resolve.js"
import type { AgentIdentity, RulesInput } from "../rules/types.js"
import { mergeEntries, translateRules, withoutAsk, type Translation } from "./index.js"

const H = "harness:claude-code/"
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const proved: AgentIdentity = { operator: "operator:drafter" }
const unproved: AgentIdentity = { operator: "operator:drafter", unproved: true }
const nobody: AgentIdentity = {}
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const NO_EXC = { decision: "deny", exception: "none" }
const lines = (t: Translation): string[] => t.entries.map(e => `${e.verdict} ${e.text}`)
const why = (t: Translation): string[] => t.untranslatable.map(u => `${u.reason}:${u.ruleId.replace(/^[^:]+:/, "").replace(H, "")}`)
const run = (block: unknown, agent: AgentIdentity = proved, harness = "claude-code") => translateRules({ harness, agent, rules: sealed(block) })

describe("what a rule becomes", () => {
  it.each([
    ["no rules block: nothing, no retention", undefined, [], [], false],
    ["a plain deny of a tool", { defaults: { rules: { [`${H}Write`]: NO_EXC } } }, ["deny Write"], [], false],
    ["a deny that admits an exception is an ask that goes to the daemon", { defaults: { rules: { [`${H}Write`]: "deny" } } }, ["ask Write"], [], true],
    ["an ask", { defaults: { rules: { [`${H}Write`]: "ask" } } }, ["ask Write"], [], true],
    ["an allow of a whole tool", { defaults: { rules: { [`${H}Read`]: "allow" } } }, ["allow Read"], [], false],
    ["an allow on a command pattern is never written", { defaults: { rules: { [`${H}Bash(git status)`]: "allow" } } }, [], ["glob_not_expressible:Bash(git status)"], false],
    ["a deny on a command pattern may only be an ask (the harness may match more)", { defaults: { rules: { [`${H}Bash(git push *)`]: NO_EXC } } }, ["ask Bash(git push *)"], [], true],
    ["an ask on a command prefix", { defaults: { rules: { [`${H}Bash(git push*)`]: "ask" } } }, ["ask Bash(git push*)"], [], true],
    ["a name prefix: deny and ask only", { defaults: { rules: { [`${H}mcp__web__*`]: NO_EXC, [`${H}mcp__x__*`]: "allow" } } }, ["deny mcp__web__*"], ["glob_not_expressible:mcp__x__*"], false],
    ["a written star is never a line, and asks for retention", { defaults: { "*": "ask", rules: { [`${H}Read`]: "allow" } } }, ["allow Read"], ["star_fallback:*"], true],
    ["a written star deny", { defaults: { "*": "deny" } }, [], ["star_fallback:*"], true],
    ["an implicit star changes nothing", { defaults: { rules: { [`${H}Read`]: "allow" } } }, ["allow Read"], [], false],
    ["a field pattern stays with the daemon", { defaults: { rules: { [`${H}Write[path=a.txt]`]: "deny" } } }, [], ["field_pattern:Write[path=a.txt]"], true],
    ["a category pattern stays with the daemon", { defaults: { rules: { "category:money": "deny" } } }, [], ["category_pattern:category:money"], true],
    ["a rule on the daemon's own targets is the daemon's door: no line, no retention", { defaults: { rules: { "app:crm/send_mail": "ask", "agentproto/config_set": "deny" } } }, [], ["daemon_door:agentproto/config_set", "daemon_door:app:crm/send_mail"], false],
    ["a rule of another harness is not ours", { defaults: { rules: { "harness:codex/Bash": "deny" } } }, [], [], false],
    ["a tool name Claude cannot spell", { defaults: { rules: { [`${H}Some.Tool`]: "ask" } } }, [], ["glob_not_expressible:Some.Tool"], true],
  ] as const)("%s", (_n, block, expected, reasons, retain) => {
    const t = block === undefined ? translateRules({ harness: "claude-code", agent: proved, rules: none }) : run(block)
    expect(lines(t)).toEqual(expected)
    expect(why(t)).toEqual([...reasons])
    expect(t.retainByRules).toBe(retain)
  })

  it("a deny above a softer, more precise rule is not written as a deny: Claude's deny would block the call the rules allow", () => {
    const t = run({ defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Bash(git status)`]: "allow" } } })
    expect(lines(t)).toEqual(["ask Bash"])
    expect(why(t)).toEqual(["glob_not_expressible:Bash(git status)"])
    expect(t.retainByRules).toBe(true)
  })

  it("an allow above a stricter, more precise rule is not written: the call would never reach the daemon", () => {
    const t = run({ defaults: { rules: { [`${H}Bash`]: "allow", [`${H}Bash(rm *)`]: "ask" } } })
    expect(lines(t)).toEqual(["ask Bash(rm *)"])
    expect(why(t)).toContain("broader_rule_wins:Bash")
  })

  it("a deny that another layer overrides is not applied, and the allow that overrides it is", () => {
    const t = run({ defaults: { rules: { [`${H}Read`]: NO_EXC } }, agents: { drafter: { rules: { [`${H}Read`]: "allow" } } } })
    expect(lines(t)).toEqual(["allow Read"])
    expect(why(t)).toEqual(["overridden:Read"])
  })

  it("an agent whose operator was not proved gets no allow of its own, and the daemon says yes itself", () => {
    const block = { agents: { drafter: { rules: { [`${H}Read`]: "allow" } } } }
    expect(lines(run(block, proved))).toEqual(["allow Read"])
    const t = run(block, unproved)
    expect(lines(t)).toEqual([])
    expect(why(t)).toEqual(["unproved_allow:Read"])
    expect(t.retainByRules).toBe(false)
  })

  it("an agent the daemon cannot name gets no line; a rule that asks or refuses still asks for retention", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: "ask", [`${H}Read`]: "allow" } } }, nobody)
    expect(lines(t)).toEqual([])
    expect(why(t)).toEqual(["agent_not_identified:Read", "agent_not_identified:Write"])
    expect(t.retainByRules).toBe(true)
    expect(run({ defaults: { rules: { [`${H}Read`]: "allow" } } }, nobody).retainByRules).toBe(false)
  })

  it("a harness whose form is not verified gets no line, and the daemon keeps the question", () => {
    const rules = { defaults: { rules: { "harness:codex/Bash": "ask", "harness:codex/Read": "allow" } } }
    const t = run(rules, proved, "codex")
    expect(lines(t)).toEqual([])
    expect(t.untranslatable.map(u => u.reason)).toEqual(["harness_form_unverified", "harness_form_unverified"])
    expect(t.retainByRules).toBe(true)
  })

  it("rules that cannot be read: nothing is written and the session retains", () => {
    const t = translateRules({ harness: "claude-code", agent: proved, rules: { sealed: { state: "unreadable", reason: "x" }, unsealed: { state: "absent" } } })
    expect([lines(t), t.retainByRules, t.untranslatable.map(u => u.reason)]).toEqual([[], true, ["unsealed_or_unreadable"]])
    const gone = translateRules({ harness: "claude-code", agent: proved, rules: sealed({ defaults: { rules: { [`${H}Read`]: "allow" } } }), sealMissing: true })
    expect([lines(gone), gone.retainByRules]).toEqual([[], true])
  })

  it("an unsealed block that asks or refuses asks for retention and writes nothing", () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ defaults: { rules: { [`${H}Read`]: "allow" } } }), unsealed: parseRulesBlock({ defaults: { rules: { [`${H}Write`]: "deny" } } }) }
    const t = translateRules({ harness: "claude-code", agent: proved, rules })
    expect(lines(t)).toEqual(["allow Read"])
    expect(why(t)).toEqual(["unsealed_or_unreadable:Write"])
    expect(t.retainByRules).toBe(true)
  })

  it("the order the rules are written in does not change the result", () => {
    const a = { defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Read`]: "allow", [`${H}Bash(git status)`]: "allow", [`${H}Write`]: "ask" } } }
    const b = { defaults: { rules: { [`${H}Write`]: "ask", [`${H}Bash(git status)`]: "allow", [`${H}Read`]: "allow", [`${H}Bash`]: NO_EXC } } }
    expect(run(a)).toEqual(run(b))
  })

  it("withoutAsk moves the asks to the list; mergeEntries only adds", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: "ask", [`${H}Read`]: "allow", [`${H}Edit`]: NO_EXC } } })
    const bare = withoutAsk(t)
    expect(lines(bare)).toEqual(["deny Edit", "allow Read"])
    expect(why(bare)).toContain("ask_not_applied:Write")
    const merged = mergeEntries({ deny: ["Read", "WebFetch"], allow: ["Glob"] }, t)
    expect(merged.deny).toEqual(["Read", "WebFetch", "Edit"])
    expect(merged.ask).toEqual(["Write"])
    expect(merged.allow).toEqual(["Glob"])
    expect(merged.dropped.map(d => d.reason)).toEqual(["existing_native_rule_wins"])
  })
})

// ---------------------------------------------------------------------------------------------------------------------------
// The main test: what the harness does with the lines, then the daemon when the call is retained, is what `resolvePolicy` alone says.
// ---------------------------------------------------------------------------------------------------------------------------

type Out = "allow" | "ask" | "deny"
interface Call { tool: string; cmd?: string }
const daemon = (rules: RulesInput, agent: AgentIdentity, c: Call): Out => {
  const r = resolvePolicy({ agent, rules, call: { target: H + c.tool, ...(c.cmd !== undefined ? { matchString: c.cmd, shell: true as const } : {}) } })
  // Nothing written names the call: the path it follows today (no question).
  return r.verdict === undefined || r.impliedDefault === true ? "allow" : r.verdict
}
const matches = (line: { tool: string; spec?: string }, c: Call): boolean => {
  if (line.spec === undefined) return line.tool.endsWith("*") ? c.tool.startsWith(line.tool.slice(0, -1)) : c.tool === line.tool
  if (line.tool !== c.tool || c.cmd === undefined) return false
  return line.spec.endsWith("*") ? c.cmd.startsWith(line.spec.slice(0, -1)) : c.cmd === line.spec
}
/** The harness with the lines (deny beats ask beats allow, as in Claude Code), then the daemon only for a retained session; a session that does not retain is answered yes by the client. */
const harnessThenDaemon = (t: Translation, rules: RulesInput, agent: AgentIdentity, c: Call): Out => {
  const hit = t.entries.filter(e => matches(e, c))
  if (hit.some(e => e.verdict === "deny")) return "deny"
  if (hit.some(e => e.verdict === "ask")) return t.retainByRules ? daemon(rules, agent, c) : "allow"
  if (hit.some(e => e.verdict === "allow")) return "allow"
  return t.retainByRules ? daemon(rules, agent, c) : "allow"
}

const CORPUS: Array<[string, unknown]> = [
  ["a plain deny", { defaults: { rules: { [`${H}Bash`]: NO_EXC } } }],
  ["a deny with the default exception", { defaults: { rules: { [`${H}Bash`]: "deny" } } }],
  ["an ask", { defaults: { rules: { [`${H}Bash`]: "ask" } } }],
  ["a broad deny, a precise allow", { defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Bash(git status)`]: "allow" } } }],
  ["a broad ask, a precise allow", { defaults: { rules: { [`${H}Bash`]: "ask", [`${H}Bash(git status*)`]: "allow" } } }],
  ["a broad allow, a precise ask", { defaults: { rules: { [`${H}Bash`]: "allow", [`${H}Bash(rm *)`]: "ask" } } }],
  ["a broad allow, a precise deny", { defaults: { rules: { [`${H}Bash`]: "allow", [`${H}Bash(git push *)`]: NO_EXC } } }],
  ["a precise deny alone", { defaults: { rules: { [`${H}Bash(git push *)`]: NO_EXC } } }],
  ["a precise allow alone", { defaults: { rules: { [`${H}Bash(git status)`]: "allow" } } }],
  ["a deny of a prefix, an allow inside it", { defaults: { rules: { [`${H}mcp__*`]: NO_EXC, [`${H}mcp__srv__ok`]: "allow" } } }],
  ["an ask of a prefix", { defaults: { rules: { [`${H}mcp__srv__*`]: "ask" } } }],
  ["an allow of a prefix", { defaults: { rules: { [`${H}mcp__srv__*`]: "allow" } } }],
  ["a written star ask and an allow", { defaults: { "*": "ask", rules: { [`${H}Read`]: "allow" } } }],
  ["a written star deny and an allow", { defaults: { "*": "deny", rules: { [`${H}Read`]: "allow" } } }],
  ["a written star allow", { defaults: { "*": "allow", rules: { [`${H}Bash`]: "ask" } } }],
  ["defaults deny, the agent allows", { defaults: { rules: { [`${H}Read`]: NO_EXC } }, agents: { drafter: { rules: { [`${H}Read`]: "allow" } } } }],
  ["defaults allow, the agent denies", { defaults: { rules: { [`${H}Read`]: "allow" } }, agents: { drafter: { rules: { [`${H}Read`]: NO_EXC } } } }],
  ["defaults ask, the agent allows a precise command", { defaults: { rules: { [`${H}Bash`]: "ask" } }, agents: { drafter: { rules: { [`${H}Bash(git status)`]: "allow" } } } }],
  ["a field rule and an allow", { defaults: { rules: { [`${H}Write`]: "allow", [`${H}Write[path=a.txt]`]: "deny" } } }],
  ["a category deny", { defaults: { rules: { "category:money": "deny", [`${H}Read`]: "allow" } } }],
  ["the daemon's own targets", { defaults: { rules: { "agentproto/config_set": "deny", "app:crm/send_mail": "ask", [`${H}Read`]: "allow" } } }],
  ["another harness", { defaults: { rules: { "harness:codex/Bash": "deny", [`${H}Read`]: "allow" } } }],
  ["an empty command pattern", { defaults: { rules: { [`${H}Bash(*)`]: "ask" } } }],
  ["an exact command and a prefix of it", { defaults: { rules: { [`${H}Bash(git push)`]: NO_EXC, [`${H}Bash(git push *)`]: "ask" } } }],
  ["two rules for one tool in two layers", { defaults: { rules: { [`${H}Write`]: "ask" } }, agents: { drafter: { rules: { [`${H}Write`]: NO_EXC } } } }],
]
const CALLS: Call[] = [
  ...["Bash"].flatMap(tool => [undefined, "git status", "git status -s", "git push", "git push origin main", "rm -rf x", "ls && git push origin main", "echo $(rm x)"].map(cmd => ({ tool, ...(cmd !== undefined ? { cmd } : {}) }))),
  ...["Read", "Write", "Edit", "WebFetch", "mcp__srv__ok", "mcp__srv__bad", "mcp__other__x"].map(tool => ({ tool })),
]
const AGENTS: Array<[string, AgentIdentity]> = [["proved", proved], ["unproved", unproved], ["unnamed", nobody]]

describe("the main test: the lines, then the daemon, say what resolvePolicy alone says", () => {
  const cases = CORPUS.flatMap(([name, block]) => AGENTS.map(([who, agent]) => [`${name} / ${who}`, block, agent] as const))
  it.each(cases)("%s", (_n, block, agent) => {
    const rules = sealed(block)
    const t = translateRules({ harness: "claude-code", agent, rules })
    const wrong = CALLS.filter(c => harnessThenDaemon(t, rules, agent, c) !== daemon(rules, agent, c))
      .map(c => `${c.tool}${c.cmd !== undefined ? ` ${c.cmd}` : ""}: lines+daemon=${harnessThenDaemon(t, rules, agent, c)} rules=${daemon(rules, agent, c)}`)
    expect(wrong).toEqual([])
  })

  it("the same holds when the session cannot retain: no ask is applied, so every ask is listed and the property is checked on what remains", () => {
    // Without retention only a lossless deny can be applied; this documents what an unretained session loses (the asks), it does not claim equivalence.
    const t = withoutAsk(run({ defaults: { rules: { [`${H}Write`]: "ask" } } }))
    expect(t.entries).toEqual([])
    expect(t.untranslatable.map(u => u.reason)).toEqual(["ask_not_applied"])
  })
})
