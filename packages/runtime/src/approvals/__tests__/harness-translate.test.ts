import { describe, expect, it } from "vitest"
import { parseRulesBlock } from "../rules/parse.js"
import { resolvePolicy } from "../rules/resolve.js"
import { splitCompound } from "../rules/shell.js"
import { parsePattern, patternMatches } from "../rules/pattern.js"
import { coveredByAllow, coveredByAsk, coveredByDeny } from "../harness-translate/claude-code.js"
import type { AgentIdentity, RulesInput } from "../rules/types.js"
import { mergeEntries, translateRules, withoutAsk, type Translation } from "../harness-translate/index.js"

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
    ["an allow of a whole tool that has no family", { defaults: { rules: { [`${H}WebFetch`]: "allow" } } }, ["allow WebFetch"], [], false],
    ["an allow on a command pattern is never written", { defaults: { rules: { [`${H}Bash(git status)`]: "allow" } } }, [], ["glob_not_expressible:Bash(git status)"], false],
    ["a deny on a command pattern may only be an ask (the harness may match more)", { defaults: { rules: { [`${H}Bash(git push *)`]: NO_EXC } } }, ["ask Bash(git push *)"], [], true],
    ["an ask on a command prefix", { defaults: { rules: { [`${H}Bash(git push*)`]: "ask" } } }, ["ask Bash(git push*)"], [], true],
    ["a name prefix: deny, ask, and allow only after `mcp__<server>__`", { defaults: { rules: { [`${H}mcp__web__*`]: NO_EXC, [`${H}mcp__x__*`]: "allow", [`${H}Re*`]: "allow" } } }, ["deny mcp__web__*", "allow mcp__x__*"], ["glob_not_expressible:Re*"], false],
    ["an allow of `mcp__*` is skipped by Claude Code, so it is not written", { defaults: { rules: { [`${H}mcp__*`]: "allow" } } }, [], ["glob_not_expressible:mcp__*"], false],
    ["a written star ask is an `ask` of every tool", { defaults: { "*": "ask", rules: { [`${H}WebFetch`]: "allow" } } }, ["allow WebFetch", "ask *"], ["star_fallback:*"], true],
    ["a written star deny is an `ask` of every tool, never a `deny *`", { defaults: { "*": "deny" } }, ["ask *"], ["star_fallback:*"], true],
    ["a written star allow is no line", { defaults: { "*": "allow" } }, [], ["star_fallback:*"], false],
    ["a rule that names every tool of the harness", { defaults: { rules: { [`${H}*`]: "deny" } } }, ["ask *"], ["star_fallback:*"], true],
    ["an implicit star changes nothing", { defaults: { rules: { [`${H}WebFetch`]: "allow" } } }, ["allow WebFetch"], [], false],
    ["a field pattern is asked at the tool", { defaults: { rules: { [`${H}Write[path=a.txt]`]: "deny" } } }, ["ask Write"], ["field_pattern:Write[path=a.txt]"], true],
    ["a category pattern can only be applied if the harness asks", { defaults: { rules: { "category:money": "deny" } } }, [], ["category_pattern:category:money"], true],
    ["a tool name Claude cannot spell can only be applied if the harness asks", { defaults: { rules: { [`${H}Some.Tool`]: "ask" } } }, [], ["glob_not_expressible:Some.Tool"], true],
    ["a rule on the daemon's own targets is the daemon's door: no line, no retention", { defaults: { rules: { "app:crm/send_mail": "ask", "agentproto/config_set": "deny" } } }, [], ["daemon_door:agentproto/config_set", "daemon_door:app:crm/send_mail"], false],
    ["a rule of another harness is not ours", { defaults: { rules: { "harness:codex/Bash": "deny" } } }, [], [], false],
  ] as const)("%s", (_n, block, expected, reasons, retain) => {
    const t = block === undefined ? translateRules({ harness: "claude-code", agent: proved, rules: none }) : run(block)
    expect(lines(t).sort()).toEqual([...expected].sort())
    expect(why(t)).toEqual([...reasons])
    expect(t.retainByRules).toBe(retain)
  })

  it("only a category and a name that cannot be spelled are 'only if asked'; every other untranslated strict rule is covered by an `ask`", () => {
    const t = run({ defaults: { "*": "ask", rules: { "category:money": "deny", [`${H}Some.Tool`]: "ask", [`${H}Write[path=a]`]: "deny", [`${H}Bash(a(b)`]: "ask" } } })
    const only = t.untranslatable.filter(u => u.onlyIfAsked).map(u => u.reason)
    expect(only.sort()).toEqual(["category_pattern", "glob_not_expressible"])
    expect(t.untranslatable.filter(u => !u.onlyIfAsked && u.coveredBy !== undefined).map(u => u.coveredBy).sort()).toEqual(["*", "Bash", "Write"])
  })

  it("a `deny Read` also stops Edit and Write in Claude Code (tried on the pinned version): it is written only when the whole family is refused without exception", () => {
    const all = Object.fromEntries(["Read", "Edit", "Write", "Grep", "Glob", "MultiEdit"].map(n => [`${H}${n}`, NO_EXC]))
    expect(lines(run({ defaults: { rules: { [`${H}Read`]: NO_EXC } } }))).toEqual(["ask Read"])
    expect(lines(run({ defaults: { rules: { [`${H}Read`]: "deny" } } }))).toEqual(["ask Read"])
    expect(lines(run({ defaults: { rules: { [`${H}Read`]: NO_EXC, [`${H}Write`]: "ask" } } })).sort()).toEqual(["ask Read", "ask Write"])
    expect(lines(run({ defaults: { rules: { [`${H}Read`]: NO_EXC, [`${H}Write`]: "allow" } } })).sort()).toEqual(["allow Write", "ask Read"])
    expect(lines(run({ defaults: { rules: { [`${H}Read`]: NO_EXC, [`${H}Edit`]: NO_EXC, [`${H}Write`]: NO_EXC } } }))).not.toContain("deny Read")
    expect(lines(run({ defaults: { rules: all } }))).toContain("deny Read")
  })

  it("a bare `deny` is written only when no exception is possible and no softer rule sits under it; the tool then disappears from the model's list", () => {
    expect(lines(run({ defaults: { rules: { [`${H}Write`]: NO_EXC } } }))).toEqual(["deny Write"])
    expect(lines(run({ defaults: { rules: { [`${H}Bash`]: NO_EXC } } }))).toEqual(["deny Bash"])
    expect(lines(run({ defaults: { rules: { [`${H}mcp__srv__*`]: NO_EXC } } }))).toEqual(["deny mcp__srv__*"])
    for (const name of ["Write", "Bash", "mcp__srv__*"]) expect(lines(run({ defaults: { rules: { [`${H}${name}`]: "deny" } } }))).toEqual([`ask ${name}`])
    expect(lines(run({ defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Bash(git status)`]: "allow" } } }))).not.toContain("deny Bash")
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

  it("a tool name that stands for a family: `allow Read` also pre-approves Grep and Glob, `deny Edit` also stops Write and NotebookEdit", () => {
    // The whole family says the same: the line is written.
    expect(lines(run({ defaults: { rules: { [`${H}Read`]: "allow", [`${H}Grep`]: "allow", [`${H}Glob`]: "allow" } } })).sort()).toEqual(["allow Glob", "allow Grep", "allow Read"])
    // Not the whole family: no `allow`, and the daemon says yes itself.
    const alone = run({ defaults: { rules: { [`${H}Read`]: "allow" } } })
    expect([lines(alone), why(alone), alone.retainByRules]).toEqual([[], ["tool_family:Read"], false])
    expect(lines(run({ defaults: { rules: { [`${H}Edit`]: "allow", [`${H}Write`]: "allow" } } }))).not.toContain("allow Edit")
    // A `deny Edit` would stop a Write the rules allow: an `ask`.
    const edit = run({ defaults: { rules: { [`${H}Edit`]: NO_EXC, [`${H}Write`]: "allow" } } })
    expect(lines(edit)).toEqual(["ask Edit", "allow Write"])
    // A `deny Read` also stops Edit and Write (not NotebookEdit): written only if all of them are denied.
    expect(lines(run({ defaults: { rules: { [`${H}Read`]: NO_EXC } } }))).toEqual(["ask Read"])
    const all = Object.fromEntries(["Read", "Grep", "Glob", "Edit", "Write", "MultiEdit"].map(t => [`${H}${t}`, NO_EXC]))
    expect(lines(run({ defaults: { rules: all } }))).toContain("deny Read")
  })

  it("the sample a rule is judged on is named by no rule: a tool called like the old sample, a command called `gitx`, cannot hide a broad rule", () => {
    const t = run({ defaults: { rules: { [`${H}mcp__srv__*`]: "ask", [`${H}mcp__srv__x`]: "allow" } } })
    expect(lines(t)).toContain("ask mcp__srv__*")
    expect(why(t)).not.toContain("overridden:mcp__srv__*")
    expect(t.retainByRules).toBe(true)
    expect(lines(run({ defaults: { rules: { [`${H}Bash`]: "ask", [`${H}Bash(git*)`]: "allow" } } }))).toContain("ask Bash")
    expect(lines(run({ defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Bash(gitx)`]: "allow" } } }))).toEqual(["ask Bash"])
  })

  it("a deny that another layer overrides is not applied, and the allow that overrides it is", () => {
    const t = run({ defaults: { rules: { [`${H}WebFetch`]: NO_EXC } }, agents: { drafter: { rules: { [`${H}WebFetch`]: "allow" } } } })
    expect(lines(t)).toEqual(["allow WebFetch"])
    expect(why(t)).toEqual(["overridden:WebFetch"])
  })

  it("an agent whose operator was not proved gets no allow of its own, and the daemon says yes itself", () => {
    const block = { agents: { drafter: { rules: { [`${H}WebFetch`]: "allow" } } } }
    expect(lines(run(block, proved))).toEqual(["allow WebFetch"])
    const t = run(block, unproved)
    expect(lines(t)).toEqual([])
    expect(why(t)).toEqual(["unproved_allow:WebFetch"])
    expect(t.retainByRules).toBe(false)
  })

  it("an agent the daemon cannot name: a rule that asks or refuses is asked at its tool, an allow is no line", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: "ask", [`${H}WebFetch`]: "allow" } } }, nobody)
    expect(lines(t)).toEqual(["ask Write"])
    expect(why(t)).toEqual(["agent_not_identified:WebFetch", "agent_not_identified:Write"])
    expect(t.retainByRules).toBe(true)
    expect(run({ defaults: { rules: { [`${H}WebFetch`]: "allow" } } }, nobody).retainByRules).toBe(false)
  })

  it("a harness whose form is not verified gets no line, and the strict rules can only be applied if the harness asks", () => {
    const rules = { defaults: { rules: { "harness:codex/Bash": "ask", "harness:codex/Read": "allow" } } }
    const t = run(rules, proved, "codex")
    expect(lines(t)).toEqual([])
    expect(t.untranslatable.map(u => [u.reason, u.onlyIfAsked])).toEqual([["harness_form_unverified", true], ["harness_form_unverified", false]])
    expect(t.retainByRules).toBe(true)
  })

  it("rules that cannot be read: every tool asks, so the daemon sees each call", () => {
    const t = translateRules({ harness: "claude-code", agent: proved, rules: { sealed: { state: "unreadable", reason: "x" }, unsealed: { state: "absent" } } })
    expect([lines(t), t.retainByRules, t.untranslatable.map(u => u.reason)]).toEqual([["ask *"], true, ["unsealed_or_unreadable"]])
    const gone = translateRules({ harness: "claude-code", agent: proved, rules: sealed({ defaults: { rules: { [`${H}WebFetch`]: "allow" } } }), sealMissing: true })
    expect([lines(gone), gone.retainByRules]).toEqual([["ask *"], true])
  })

  it("an unsealed block that asks or refuses is asked at its tool", () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ defaults: { rules: { [`${H}WebFetch`]: "allow" } } }), unsealed: parseRulesBlock({ defaults: { rules: { [`${H}Write`]: "deny", [`${H}*`]: "ask" } } }) }
    const t = translateRules({ harness: "claude-code", agent: proved, rules })
    expect(lines(t).sort()).toEqual(["ask *", "ask Write"])
    expect(t.retainByRules).toBe(true)
  })

  it("the order the rules are written in does not change the result", () => {
    const a = { defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}WebFetch`]: "allow", [`${H}Bash(git status)`]: "allow", [`${H}Write`]: "ask" } } }
    const b = { defaults: { rules: { [`${H}Write`]: "ask", [`${H}Bash(git status)`]: "allow", [`${H}WebFetch`]: "allow", [`${H}Bash`]: NO_EXC } } }
    expect(run(a)).toEqual(run(b))
  })

  it("withoutAsk moves the asks to the list; mergeEntries only adds", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: "ask", [`${H}WebFetch`]: "allow", [`${H}Glob`]: NO_EXC } } })
    const bare = withoutAsk(t)
    expect(lines(bare)).toEqual(["deny Glob", "allow WebFetch"])
    expect(why(bare)).toContain("ask_not_applied:Write")
    const merged = mergeEntries({ deny: ["Read", "WebFetch"], allow: ["Glob"] }, t)
    expect(merged.deny).toEqual(["Read", "WebFetch", "Glob"])
    expect(merged.ask).toEqual(["Write"])
    expect(merged.allow).toEqual(["Glob"])
    expect(merged.dropped.map(d => d.reason)).toEqual(["existing_native_rule_wins"])
  })
})

// ---------------------------------------------------------------------------------------------------------------------------
// The main test, on two models of what the harness does. `resolvePolicy` alone is the reference.
//   A. "the harness always asks what no line names, and the daemon sees it when the session retains" (the favourable model);
//   B. "the harness says yes by itself to what no line names" (Claude Code does not ask for reads, commands judged harmless, acceptEdits...):
//      every call `resolvePolicy` asks about or refuses must then be covered by a line that asks or refuses it, or be a declared gap
//      (`onlyIfAsked`: the rule applies only if the harness happens to ask).
// ---------------------------------------------------------------------------------------------------------------------------

type Out = "allow" | "ask" | "deny"
interface Call { tool: string; cmd?: string }
const daemon = (rules: RulesInput, agent: AgentIdentity, launchers: AgentIdentity[], c: Call): Out => {
  const r = resolvePolicy({ agent, launchers, rules, call: { target: H + c.tool, ...(c.cmd !== undefined ? { matchString: c.cmd, shell: true as const } : {}) } })
  // Nothing written names the call: the path it follows today (no question).
  return r.verdict === undefined || r.impliedDefault === true ? "allow" : r.verdict
}
/** What Claude Code matches in a command: each subcommand of a compound one, and what a command substitution holds (documented: ask and deny rules apply when any subcommand matches). */
const partsOf = (cmd: string): string[] => {
  const out = [...splitCompound(cmd).parts]
  for (const m of cmd.matchAll(/\$\(([^)]*)\)/g)) out.push(...splitCompound(m[1]!).parts)
  return out
}
const lineHits = (l: { tool: string; spec?: string; verdict: string }, c: Call): boolean => {
  if (l.tool === "*") return true
  if (l.spec !== undefined) {
    if (l.tool !== c.tool || c.cmd === undefined) return false
    return partsOf(c.cmd).some(p => (l.spec!.endsWith("*") ? p.startsWith(l.spec!.slice(0, -1)) : p === l.spec))
  }
  if (l.tool.endsWith("*")) return c.tool.startsWith(l.tool.slice(0, -1))
  return (l.verdict === "allow" ? coveredByAllow(l.tool) : l.verdict === "deny" ? coveredByDeny(l.tool) : coveredByAsk(l.tool)).includes(c.tool)
}
/** What the session ends up doing for `c`: `native` says whether a line decided, `gap` whether a declared gap covers a call the daemon would ask or refuse. */
function outcome(t: Translation, rules: RulesInput, agent: AgentIdentity, launchers: AgentIdentity[], c: Call, yesAlone: boolean): { out: Out; reaches: boolean } {
  const hit = t.entries.filter(e => lineHits(e, c))
  if (hit.some(e => e.verdict === "deny")) return { out: "deny", reaches: false }
  if (hit.some(e => e.verdict === "ask")) return { out: t.retainByRules ? daemon(rules, agent, launchers, c) : "allow", reaches: true }
  if (hit.some(e => e.verdict === "allow")) return { out: "allow", reaches: false }
  // No line names the call: model A has the harness ask (the daemon sees it when the session retains); model B has it say yes alone.
  return yesAlone ? { out: "allow", reaches: false } : { out: t.retainByRules ? daemon(rules, agent, launchers, c) : "allow", reaches: true }
}
const declaredGap = (t: Translation, c: Call): boolean =>
  t.untranslatable.some(u => u.onlyIfAsked && (u.pattern === "*" || (() => { try { return patternMatches(parsePattern(u.pattern), { key: H + c.tool, matchString: c.cmd, input: undefined }) } catch { return false } })()))

const BASH_CMDS = [undefined, "git status", "git status -s", "git push", "git push origin main", "rm -rf x", "ls", "lsof", "ls && git push origin main", "echo $(rm x)", "gitx", "timeout 5 git push"]
const OTHER_TOOLS = ["Read", "Write", "Edit", "Grep", "Glob", "NotebookEdit", "WebFetch", "mcp__srv__ok", "mcp__srv__x", "mcp__other__y", "Weird"]
const CALLS: Call[] = [...BASH_CMDS.map(cmd => ({ tool: "Bash", ...(cmd !== undefined ? { cmd } : {}) })), ...OTHER_TOOLS.map(tool => ({ tool }))]

/** Both models, for one rule set and agent: the calls on which a model disagrees with `resolvePolicy`. */
function disagreements(rules: RulesInput, agent: AgentIdentity, launchers: AgentIdentity[] = []): string[] {
  const t = translateRules({ harness: "claude-code", agent, launchers, rules })
  const wrong: string[] = []
  for (const c of CALLS) {
    const want = daemon(rules, agent, launchers, c)
    const name = `${c.tool}${c.cmd !== undefined ? ` ${c.cmd}` : ""}`
    const a = outcome(t, rules, agent, launchers, c, false)
    if (a.out !== want) wrong.push(`A ${name}: ${a.out} want ${want}`)
    const b = outcome(t, rules, agent, launchers, c, true)
    if (b.out !== want && !(want !== "allow" && declaredGap(t, c))) wrong.push(`B ${name}: ${b.out} want ${want}`)
  }
  return wrong
}

// ---------------------------------------------------------------------------------------------------------------------------
// A check that does not read `resolvePolicy` (point of the review of the tie defect): for each link of the chain (the agent, then its
// launcher), the first layer that holds a rule naming the call is read straight from the written block. When every rule it holds that
// names the call asks or refuses, the link's own answer is at least the weakest of them, whatever the precision order: the final
// result cannot then be an allow, nor the implied default. Only the patterns whose reading is certain are used (a name, a prefix of
// a name, `*`); a call with a command, a field or a category is left out, since another rule could then be the more precise.
// ---------------------------------------------------------------------------------------------------------------------------
const RANK_OF: Record<string, number> = { allow: 0, ask: 1, deny: 2 }
type Block = { defaults?: { rules?: Record<string, unknown> }; agents?: Record<string, { rules?: Record<string, unknown> }> }
const decisionOf = (v: unknown): string => (typeof v === "string" ? v : (v as { decision: string }).decision)
/** `true`/`false` when the written pattern names the tool for certain, `undefined` when it cannot be read without the engine. */
function names(pattern: string, tool: string): boolean | undefined {
  if (!pattern.startsWith(H)) return false
  const rest = pattern.slice(H.length)
  if (rest.includes("[") || rest.includes("(")) return undefined
  return rest.endsWith("*") ? tool.startsWith(rest.slice(0, -1)) : rest === tool
}
function writtenFloor(block: Block, agentLinks: string[], c: Call): number {
  if (c.cmd !== undefined) return 0
  let floor = 0
  for (let i = 0; i < agentLinks.length; i += 1) {
    // The layers of its own role, or its launcher's when its role has none (AIP-7, "Sub-agents").
    const own = agentLinks.slice(i).find(l => block.agents?.[l] !== undefined)
    for (const layer of [own === undefined ? undefined : block.agents![own]!.rules, block.defaults?.rules]) {
      const hits = Object.entries(layer ?? {}).map(([pat, v]) => ({ named: names(pat, c.tool), decision: decisionOf(v) }))
      if (hits.some(h => h.named === undefined)) break
      const named = hits.filter(h => h.named === true)
      if (named.length === 0) continue
      floor = Math.max(floor, named.some(h => h.decision === "allow") ? 0 : Math.min(...named.map(h => RANK_OF[h.decision]!)))
      break
    }
  }
  return floor
}
/** Calls on which a written `ask`/`deny` of a link was lost on the way to the final answer. */
function lostWritten(block: Block, rules: RulesInput, agent: AgentIdentity, launchers: AgentIdentity[]): string[] {
  if (agent.operator === undefined) return []
  const links = ["drafter", ...launchers.map(l => l.operator!.replace("operator:", ""))]
  const lost: string[] = []
  for (const c of CALLS) {
    const floor = writtenFloor(block, links, c)
    if (floor === 0) continue
    const r = resolvePolicy({ agent, launchers, rules, call: { target: H + c.tool } })
    if (r.verdict === undefined || r.impliedDefault === true || RANK_OF[r.verdict]! < floor) lost.push(`${c.tool}: ${r.verdict}${r.impliedDefault ? " (implied)" : ""} want at least ${floor === 2 ? "deny" : "ask"}`)
  }
  return lost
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
  ["an allow of a server prefix", { defaults: { rules: { [`${H}mcp__srv__*`]: "allow" } } }],
  ["a server prefix asked, one of its tools allowed", { defaults: { rules: { [`${H}mcp__srv__*`]: "ask", [`${H}mcp__srv__x`]: "allow" } } }],
  ["an allow of a prefix outside mcp", { defaults: { rules: { [`${H}Re*`]: "allow", [`${H}Read`]: "allow" } } }],
  ["a deny of a prefix outside mcp", { defaults: { rules: { [`${H}We*`]: NO_EXC } } }],
  ["a written star ask and an allow", { defaults: { "*": "ask", rules: { [`${H}Read`]: "allow" } } }],
  ["a written star deny and an allow", { defaults: { "*": "deny", rules: { [`${H}Read`]: "allow" } } }],
  ["a written star allow", { defaults: { "*": "allow", rules: { [`${H}Bash`]: "ask" } } }],
  ["defaults deny, the agent allows", { defaults: { rules: { [`${H}Read`]: NO_EXC } }, agents: { drafter: { rules: { [`${H}Read`]: "allow" } } } }],
  ["defaults allow, the agent denies", { defaults: { rules: { [`${H}Read`]: "allow" } }, agents: { drafter: { rules: { [`${H}Read`]: NO_EXC } } } }],
  ["defaults ask, the agent allows a precise command", { defaults: { rules: { [`${H}Bash`]: "ask" } }, agents: { drafter: { rules: { [`${H}Bash(git status)`]: "allow" } } } }],
  ["a field rule and an allow", { defaults: { rules: { [`${H}Write`]: "allow", [`${H}Write[path=a.txt]`]: "deny" } } }],
  ["a field rule alone", { defaults: { rules: { [`${H}Write[path=a.txt]`]: "ask" } } }],
  ["a category deny", { defaults: { rules: { "category:money": "deny", [`${H}Read`]: "allow" } } }],
  ["the daemon's own targets", { defaults: { rules: { "agentproto/config_set": "deny", "app:crm/send_mail": "ask", [`${H}Read`]: "allow" } } }],
  ["another harness", { defaults: { rules: { "harness:codex/Bash": "deny", [`${H}Read`]: "allow" } } }],
  ["an empty command pattern", { defaults: { rules: { [`${H}Bash(*)`]: "ask" } } }],
  ["an exact command and a prefix of it", { defaults: { rules: { [`${H}Bash(git push)`]: NO_EXC, [`${H}Bash(git push *)`]: "ask" } } }],
  ["two rules for one tool in two layers", { defaults: { rules: { [`${H}Write`]: "ask" } }, agents: { drafter: { rules: { [`${H}Write`]: NO_EXC } } } }],
  ["Read allowed alone: Grep and Glob would be pre-approved too", { defaults: { rules: { [`${H}Read`]: "allow" } } }],
  ["Read, Grep and Glob all allowed", { defaults: { rules: { [`${H}Read`]: "allow", [`${H}Grep`]: "allow", [`${H}Glob`]: "allow" } } }],
  ["Edit allowed alone: Write and NotebookEdit would be pre-approved too", { defaults: { rules: { [`${H}Edit`]: "allow" } } }],
  ["Edit denied, Write allowed", { defaults: { rules: { [`${H}Edit`]: NO_EXC, [`${H}Write`]: "allow" } } }],
  ["Read denied alone: a Read deny also stops Edit and Write", { defaults: { rules: { [`${H}Read`]: NO_EXC } } }],
  ["Read denied with the whole family denied", { defaults: { rules: { [`${H}Read`]: NO_EXC, [`${H}Grep`]: NO_EXC, [`${H}Glob`]: NO_EXC, [`${H}Edit`]: NO_EXC, [`${H}Write`]: NO_EXC, [`${H}MultiEdit`]: NO_EXC } } }],
  ["a server prefix asked, a tool named like the old sample allowed", { defaults: { rules: { [`${H}mcp__srv__*`]: "ask", [`${H}mcp__srv__x`]: "allow" } } }],
  ["a command named like the old sample", { defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Bash(gitx)`]: "allow" } } }],
]
const AGENTS: Array<[string, AgentIdentity, AgentIdentity[]]> = [
  ["proved", proved, []], ["unproved", unproved, []], ["unnamed", nobody, []],
  ["proved, launched by a stricter agent", proved, [{ operator: "operator:boss" }]],
  ["proved, launched by a softer agent", proved, [{ operator: "operator:boss" }]],
]
const withBoss = (block: unknown, strict: boolean): unknown => ({
  ...(block as object),
  agents: { ...((block as { agents?: object }).agents ?? {}), boss: { rules: strict ? { [`${H}Bash`]: "ask", [`${H}Write`]: NO_EXC, [`${H}Read`]: "ask" } : { [`${H}Bash`]: "allow", [`${H}Write`]: "allow", [`${H}Read`]: "allow" } } },
})

describe("the main test: lines, then the daemon, say what resolvePolicy alone says (two models)", () => {
  const cases = CORPUS.flatMap(([name, block]) => AGENTS.map(([who, agent, launchers], i) => [`${name} / ${who}`, i === 3 ? withBoss(block, true) : i === 4 ? withBoss(block, false) : block, agent, launchers] as const))
  it.each(cases)("%s", (_n, block, agent, launchers) => {
    expect(disagreements(sealed(block), agent, [...launchers])).toEqual([])
    expect(lostWritten(block as Block, sealed(block), agent, [...launchers])).toEqual([])
  })

  it("the check that does not read resolvePolicy sees a written ask lost to the implied one (a launcher over an agent with a layer of its own)", () => {
    const block = { defaults: {}, agents: { drafter: { rules: { [`${H}Read`]: "allow" } }, boss: { rules: { [`${H}Bash`]: "ask" } } } }
    expect(writtenFloor(block, ["drafter", "boss"], { tool: "Bash" })).toBe(1)
    expect(lostWritten(block, sealed(block), proved, [{ operator: "operator:boss" }])).toEqual([])
  })

  it("an unsealed block that is stricter, next to a sealed one", () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ defaults: { rules: { [`${H}Read`]: "allow", [`${H}Bash`]: "allow" } } }), unsealed: parseRulesBlock({ defaults: { rules: { [`${H}Bash(rm *)`]: "deny", [`${H}Write`]: "ask", "category:money": "deny" } } }) }
    for (const agent of [proved, unproved, nobody]) expect(disagreements(rules, agent)).toEqual([])
  })

  it("a sample no written pattern names: an `ask` of a server prefix and a tool called like the old sample do not hide the broad rule", () => {
    const t = run({ defaults: { rules: { [`${H}mcp__srv__*`]: "ask", [`${H}mcp__srv__x`]: "allow" } } })
    expect(lines(t)).toContain("ask mcp__srv__*")
    expect(t.untranslatable.find(u => u.ruleId.endsWith("mcp__srv__*"))?.reason).not.toBe("overridden")
    expect(t.retainByRules).toBe(true)
    const c = run({ defaults: { rules: { [`${H}Bash`]: "ask", [`${H}Bash(git*)`]: "allow" } } })
    expect(lines(c)).toContain("ask Bash")
  })

  // A deterministic generator (fixed seed): rule sets built from layers, stars and patterns of every kind, checked on both models.
  const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const PATTERNS = [
    "Bash", "Read", "Write", "Edit", "Grep", "Glob", "NotebookEdit", "WebFetch", "mcp__srv__ok", "mcp__srv__x", "mcp__other__y",
    "Bash(git status)", "Bash(git push *)", "Bash(rm *)", "Bash(ls*)", "Bash(git push)", "Bash(gitx)", "Bash(*)",
    "mcp__*", "mcp__srv__*", "mcp__srv__o*", "We*", "Re*", "*",
    "Write[path=a.txt]", "Edit[file_path]", "category:money", "agentproto/config_set", "app:crm/send_mail", "harness:codex/Bash",
  ].map(p => (p.includes(":") && !p.startsWith("category:") ? p : p === "*" ? `${H}*` : p.startsWith("category:") ? p : `${H}${p}`))
  const DECISIONS: unknown[] = ["allow", "allow", "ask", "ask", "deny", NO_EXC, NO_EXC]
  const layerOf = (r: () => number, n: number): { rules: Record<string, unknown>; star?: string } => {
    const rules: Record<string, unknown> = {}
    for (let i = 0; i < n; i += 1) rules[PATTERNS[Math.floor(r() * PATTERNS.length)]!] = DECISIONS[Math.floor(r() * DECISIONS.length)]
    return { rules, ...(r() < 0.15 ? { star: ["allow", "ask", "deny"][Math.floor(r() * 3)]! } : {}) }
  }
  it("four hundred rule sets, five agents each, both models", () => {
    const r = rng(20261224)
    const failures: string[] = []
    for (let n = 0; n < 400; n += 1) {
      const d = layerOf(r, Math.floor(r() * 5))
      const a = layerOf(r, Math.floor(r() * 4))
      const boss = layerOf(r, Math.floor(r() * 3))
      const block = {
        defaults: { ...(d.star ? { "*": d.star } : {}), rules: d.rules },
        agents: { drafter: { ...(a.star ? { "*": a.star } : {}), rules: a.rules }, boss: { rules: boss.rules } },
      }
      const unsealedBlock = r() < 0.25 ? parseRulesBlock({ defaults: { rules: layerOf(r, 2).rules } }) : { state: "absent" as const }
      const rules: RulesInput = { sealed: parseRulesBlock(block), unsealed: unsealedBlock }
      for (const [who, agent, launchers] of [["proved", proved, []], ["unproved", unproved, []], ["unnamed", nobody, []], ["launched", proved, [{ operator: "operator:boss" }]], ["unproved launched", unproved, [{ operator: "operator:boss" }]]] as Array<[string, AgentIdentity, AgentIdentity[]]>) {
        const wrong = [...disagreements(rules, agent, launchers), ...lostWritten(block as Block, rules, agent, launchers).map(l => `LOST ${l}`)]
        if (wrong.length > 0) failures.push(`#${n} ${who}: ${JSON.stringify(block)} unsealed=${JSON.stringify(unsealedBlock.state === "ok" ? [...unsealedBlock.rules.layers.values()].map(l => l.rules.map(x => x.pattern.text + ":" + x.decision)) : null)} -> ${wrong.slice(0, 3).join(" | ")}`)
      }
    }
    expect(failures.slice(0, 6)).toEqual([])
  })
})
