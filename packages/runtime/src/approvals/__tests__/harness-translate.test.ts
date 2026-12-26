import { describe, expect, it } from "vitest"
import { parseRulesBlock } from "../rules/parse.js"
import { resolvePolicy } from "../rules/resolve.js"
import { splitCompound } from "../rules/shell.js"
import { parsePattern, patternMatches } from "../rules/pattern.js"
import type { AgentIdentity, ParsedPattern, RulesInput } from "../rules/types.js"
import { mergeEntries, translateRules, withoutAsk, type Translation } from "../harness-translate/index.js"

const H = "harness:claude-code/"
const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const proved: AgentIdentity = { operator: "operator:drafter" }
const unproved: AgentIdentity = { operator: "operator:drafter", unproved: true }
const nobody: AgentIdentity = {}
const BOSS: AgentIdentity = { operator: "operator:boss" }
const NO_EXC = { decision: "deny", exception: "none" }
const lines = (t: Translation): string[] => t.entries.map(e => e.text)
const why = (t: Translation): string[] => t.untranslatable.map(u => `${u.reason}:${u.ruleId.replace(/^[^:]+:/, "").replace(H, "")}`)
const run = (block: unknown, agent: AgentIdentity = proved, harness = "claude-code") => translateRules({ harness, agent, rules: sealed(block) })

describe("what a rule becomes: an `ask` line, never an `allow` or a `deny`", () => {
  it.each([
    ["no rules block: nothing, no retention", undefined, [], false],
    ["a deny of a tool is asked, and the daemon refuses it", { defaults: { rules: { [`${H}Write`]: NO_EXC } } }, ["Write"], true],
    ["a deny that admits an exception is asked too", { defaults: { rules: { [`${H}Write`]: "deny" } } }, ["Write"], true],
    ["an ask", { defaults: { rules: { [`${H}Write`]: "ask" } } }, ["Write"], true],
    ["a lone allow gives nothing", { defaults: { rules: { [`${H}WebFetch`]: "allow", [`${H}mcp__srv__*`]: "allow", [`${H}Bash(git status)`]: "allow" } } }, [], false],
    ["a lone allow star gives nothing", { defaults: { "*": "allow", rules: { [`${H}WebFetch`]: "allow" } } }, [], false],
    ["a command pattern keeps its command", { defaults: { rules: { [`${H}Bash(git push *)`]: NO_EXC } } }, ["Bash(git push *)"], true],
    ["a prefix of tools", { defaults: { rules: { [`${H}mcp__srv__*`]: "ask" } } }, ["mcp__srv__*"], true],
    ["a deny of Read is no family: the Read tool alone is asked", { defaults: { rules: { [`${H}Read`]: NO_EXC } } }, ["Read"], true],
    ["a deny of a prefix is asked at the prefix", { defaults: { rules: { [`${H}Edit*`]: NO_EXC, [`${H}R*`]: NO_EXC } } }, ["Edit*", "R*"], true],
    ["a written star that asks: every tool", { defaults: { "*": "ask" } }, ["*"], true],
    ["a written star that refuses: every tool is asked", { defaults: { "*": "deny" } }, ["*"], true],
    ["a short prefix of `harness:` reaches this harness whole", { defaults: { rules: { "h*": "deny" } } }, ["*"], true],
    ["a longer short prefix too", { defaults: { rules: { "har*": "ask", "harness:cl*": "ask" } } }, ["*"], true],
    ["a name Claude Code cannot spell: every tool is asked", { defaults: { rules: { [`${H}weird.tool`]: NO_EXC } } }, ["*"], true],
    ["the daemon's own targets and another harness: nothing for this harness", { defaults: { rules: { "agentproto/config_set": "deny", "harness:codex/Bash": "ask" } } }, [], false],
  ] as const)("%s", (_n, block, want, retain) => {
    const t = run(block)
    expect([lines(t), t.retainByRules]).toEqual([[...want], retain])
    expect(t.entries.every(e => e.verdict === "ask")).toBe(true)
  })

  it("a deny is written as an ask that remembers it was a deny; a field or a category cannot be spelled", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: NO_EXC, [`${H}Edit[path=a.txt]`]: "ask" } } })
    expect(t.entries.map(e => [e.text, e.from])).toEqual([["Edit", "ask"], ["Write", "deny"]])
    expect(why(t)).toEqual(["field_pattern:Edit[path=a.txt]"])
    expect(t.untranslatable[0]).toMatchObject({ coveredBy: "Edit", onlyIfAsked: false })
    const c = run({ defaults: { rules: { "category:money": "deny" } } })
    expect([lines(c), c.untranslatable.map(u => [u.reason, u.onlyIfAsked]), c.retainByRules]).toEqual([[], [["category_pattern", true]], true])
  })

  it("the star of an identity that is not proved is skipped by the engine: a farther star that asks is still written", () => {
    const block = { defaults: { "*": "ask" }, agents: { drafter: { "*": "allow" } } }
    expect(lines(run(block, unproved))).toEqual(["*"])
    expect(lines(run(block, proved))).toEqual(["*"])
    expect(lines(run({ defaults: { "*": "ask" }, agents: { boss: { "*": "allow" } } }, { operator: "operator:drafter" }))).toEqual(["*"])
    const launched = translateRules({ harness: "claude-code", agent: proved, launchers: [BOSS], rules: sealed({ defaults: { "*": "ask" }, agents: { boss: { "*": "allow" } } }) })
    expect(lines(launched)).toEqual(["*"])
  })

  it("a launcher with no operator: the engine reads every layer for it, so a rule of a layer that belongs to nobody of the chain is asked", () => {
    const block = { agents: { other: { rules: { [`${H}Bash`]: NO_EXC } }, drafter: { rules: { [`${H}Read`]: "allow" } } }, defaults: { "*": "allow" } }
    const launched = (l: AgentIdentity) => lines(translateRules({ harness: "claude-code", agent: proved, launchers: [l], rules: sealed(block) }))
    expect(launched(nobody)).toEqual(["Bash"])
    expect(launched({ operator: "operator:boss" })).toEqual([])
    expect(launched({ operator: "operator:ghost" })).toEqual([])
    const starred = { agents: { other: { "*": "ask" } } }
    expect(lines(translateRules({ harness: "claude-code", agent: proved, launchers: [nobody], rules: sealed(starred) }))).toEqual(["*"])
  })

  it("a launcher with no operator widens the layers read, not the lines: a precise rule keeps its precise line, and a distinct reason names the launcher", () => {
    const block = { agents: { other: { rules: { [`${H}Bash(rm *)`]: NO_EXC, [`${H}Write[path=a]`]: "ask" } }, drafter: { rules: { [`${H}Read`]: "ask" } } } }
    const t = translateRules({ harness: "claude-code", agent: proved, launchers: [nobody], rules: sealed(block) })
    expect(lines(t)).toEqual(["Bash(rm *)", "Read", "Write"])
    // The rule of the layer found only through the launcher says so; the agent's own layer does not.
    expect(t.untranslatable.filter(u => u.reason === "launcher_not_identified").map(u => u.ruleId)).toEqual([`other:${H}Bash(rm *)`])
    expect(why(t)).not.toContain("agent_not_identified:Bash(rm *)")
    // The agent itself with no operator is the other case: the wide path, as before.
    expect(lines(translateRules({ harness: "claude-code", agent: nobody, rules: sealed(block) }))).toEqual(["Bash", "Read", "Write"])
    const starred = translateRules({ harness: "claude-code", agent: proved, launchers: [nobody], rules: sealed({ agents: { other: { "*": "ask" } } }) })
    expect([lines(starred), starred.untranslatable.map(u => u.reason)]).toEqual([["*"], ["launcher_not_identified"]])
  })

  it("a chain that is entirely named: a rule of an agent that is not in it gives no line", () => {
    const block = { defaults: { rules: { [`${H}Read`]: "allow" } }, agents: { other: { "*": "deny", rules: { [`${H}Bash`]: NO_EXC, [`${H}Write`]: "ask" } }, stranger: { rules: { [`${H}Edit`]: "ask" } } } }
    for (const [agent, launchers] of [[proved, []], [unproved, []], [proved, [BOSS]], [unproved, [BOSS, { operator: "operator:ghost" }]]] as const) {
      const t = translateRules({ harness: "claude-code", agent, launchers: [...launchers], rules: sealed(block) })
      expect([lines(t), t.retainByRules]).toEqual([[], false])
    }
  })

  it("a group and an agent of the same name stay apart", () => {
    const block = { groups: { drafter: { rules: { [`${H}Write[path=a]`]: "ask", [`${H}Read`]: "deny" } } }, agents: { drafter: { extends: "group:drafter", rules: { [`${H}Write[path=a]`]: "ask" } } } }
    const t = run(block)
    expect(lines(t)).toEqual(["Read", "Write"])
    expect(t.untranslatable.filter(u => u.reason === "field_pattern")).toHaveLength(2)
  })

  it("an agent the daemon cannot name: a rule that asks or refuses is asked at its tool, an allow is no line", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: "ask", [`${H}Bash(rm *)`]: NO_EXC, [`${H}WebFetch`]: "allow" } } }, nobody)
    expect(lines(t)).toEqual(["Bash", "Write"])
    expect(why(t)).toEqual(["agent_not_identified:Bash(rm *)", "agent_not_identified:Write"])
    expect(run({ defaults: { rules: { [`${H}WebFetch`]: "allow" } } }, nobody).retainByRules).toBe(false)
  })

  it("an unsealed block that asks or refuses is asked at its tool; one that allows is nothing", () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ defaults: { rules: { [`${H}WebFetch`]: "allow" } } }), unsealed: parseRulesBlock({ defaults: { rules: { [`${H}Write`]: "deny", [`${H}Read`]: "allow", [`${H}Bash(rm *)`]: "ask" } } }) }
    const t = translateRules({ harness: "claude-code", agent: proved, rules })
    expect(lines(t)).toEqual(["Bash", "Write"])
  })

  it("a harness whose form is not verified gets no line, and the strict rules can only be applied if the harness asks", () => {
    const t = run({ defaults: { rules: { "harness:codex/Bash": "ask", "harness:codex/Read": "allow" } } }, proved, "codex")
    expect(lines(t)).toEqual([])
    expect(t.untranslatable.map(u => [u.reason, u.onlyIfAsked])).toEqual([["harness_form_unverified", true]])
    expect(t.retainByRules).toBe(true)
  })

  it("rules that cannot be read: every tool asks, so the daemon sees each call", () => {
    const t = translateRules({ harness: "claude-code", agent: proved, rules: { sealed: { state: "unreadable", reason: "x" }, unsealed: { state: "absent" } } })
    expect([lines(t), t.retainByRules, t.untranslatable.map(u => u.reason)]).toEqual([["*"], true, ["unsealed_or_unreadable"]])
    expect(lines(translateRules({ harness: "claude-code", agent: proved, rules: sealed({}), sealMissing: true }))).toEqual(["*"])
  })

  it("the order the rules are written in does not change the result", () => {
    const a = { defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}WebFetch`]: "allow", [`${H}Bash(git status)`]: "allow", [`${H}Write`]: "ask" } } }
    const b = { defaults: { rules: { [`${H}Write`]: "ask", [`${H}Bash(git status)`]: "allow", [`${H}WebFetch`]: "allow", [`${H}Bash`]: NO_EXC } } }
    expect(run(a)).toEqual(run(b))
  })

  it("withoutAsk: no line, every rule listed as applying only if the harness asks; a deny is said not to be applied", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: "ask", [`${H}Glob`]: NO_EXC, [`${H}Edit[path=a]`]: "ask" } } })
    const bare = withoutAsk(t)
    expect(bare.entries).toEqual([])
    expect(bare.untranslatable.map(u => [u.reason, u.onlyIfAsked, u.coveredBy])).toEqual(expect.arrayContaining([["deny_not_applied", true, undefined], ["ask_not_applied", true, undefined], ["field_pattern", true, undefined]]))
    expect(bare.untranslatable.every(u => u.onlyIfAsked && u.coveredBy === undefined)).toBe(true)
    expect(bare.retainByRules).toBe(t.retainByRules)
  })

  it("mergeEntries only adds our asks: an operator's deny stays and wins, an operator's allow is beaten by our ask", () => {
    const t = run({ defaults: { rules: { [`${H}Write`]: "ask", [`${H}Glob`]: NO_EXC } } })
    const merged = mergeEntries({ deny: ["Read", "Write"], ask: ["Bash"], allow: ["Glob"] }, t)
    expect(merged).toEqual({ deny: ["Read", "Write"], ask: ["Bash", "Glob", "Write"], allow: ["Glob"] })
    expect(mergeEntries(merged, t)).toEqual(merged)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------
// The property. `resolvePolicy` alone is the reference, and it never reads the translator. For every call the engine judges `deny`, or `ask`
// by a written rule, the lines must ask about it (or the rule must be declared `onlyIfAsked`), and the session must retain. The calls are drawn
// from the WRITTEN patterns (a name just under each prefix and just beside it, the commands each glob names), never from the translator's own sample.
// ---------------------------------------------------------------------------------------------------------------------------

interface Call { tool: string; cmd?: string }
const want = (rules: RulesInput, agent: AgentIdentity, launchers: AgentIdentity[], c: Call): "need" | "free" => {
  // A command written with extra spaces is judged by the engine on its reading (`rules/readings.ts`), where the words are joined by one space; the lines handed to Claude Code compare the text as written, so for such a command they are not the same question and the property does not apply. Only commands with a double space are left out.
  if (c.cmd?.includes("  ")) return "free"
  const r = resolvePolicy({ agent, launchers, rules, call: { target: H + c.tool, ...(c.cmd !== undefined ? { matchString: c.cmd, shell: true as const } : {}) } })
  return r.verdict === "deny" || (r.verdict === "ask" && r.impliedDefault !== true) ? "need" : "free"
}
/** What Claude Code matches in a command: each subcommand of a compound one, and what a command substitution holds. A trailing ` *` also matches the bare command (see `claude-code.ts`). */
const partsOf = (cmd: string): string[] => {
  const out = [...splitCompound(cmd).parts]
  for (const m of cmd.matchAll(/\$\(([^)]*)\)/g)) out.push(...splitCompound(m[1]!).parts)
  return out
}
const lineHits = (l: { tool: string; spec?: string }, c: Call): boolean => {
  if (l.tool === "*") return true
  if (l.spec !== undefined) return l.tool === c.tool && c.cmd !== undefined && partsOf(c.cmd).some(p => (l.spec!.endsWith("*") ? p.startsWith(l.spec!.slice(0, -1)) || (l.spec!.endsWith(" *") && p === l.spec!.slice(0, -2)) : p === l.spec))
  return l.tool.endsWith("*") ? c.tool.startsWith(l.tool.slice(0, -1)) : l.tool === c.tool
}
const declaredGap = (t: Translation, c: Call): boolean =>
  t.untranslatable.some(u => u.onlyIfAsked && (u.pattern === "*" || (() => { try { return patternMatches(parsePattern(u.pattern), { key: H + c.tool, matchString: c.cmd, input: undefined }) } catch { return false } })()))

const patternsOf = (rules: RulesInput): ParsedPattern[] => {
  const out: ParsedPattern[] = []
  for (const state of [rules.sealed, rules.unsealed]) if (state.state === "ok") for (const l of state.rules.layers.values()) for (const r of l.rules) out.push(r.pattern)
  return out
}
/** The calls the written patterns name: each tool just under a prefix, just beside it, and each command a glob names, never the translator's sample. */
function callsOf(rules: RulesInput): Call[] {
  const tools = new Set(["Bash", "Read", "Write", "Edit", "mcp__srv__ok", "Zed"])
  const cmds = new Set<string>()
  for (const p of patternsOf(rules)) {
    if (p.toolKind === "exact" && p.toolValue.startsWith(H)) tools.add(p.toolValue.slice(H.length))
    if (p.toolKind === "prefix" && p.toolValue.startsWith(H)) {
      const n = p.toolValue.slice(H.length)
      for (const t of [n, `${n}z`, `${n}zz`, `${n}zz_sample_7f3a`, `${n.slice(0, -1)}Q`, `${n}ok`]) if (t !== "") tools.add(t)
    }
    if (p.glob !== undefined) {
      const g = p.glob
      for (const c of [g, `${g} x`, `${g}z`, g.replaceAll("*", "abc"), g.replace(/ ?\*$/, ""), `${g.replace(/ ?\*$/, "")} zz`, `${g.slice(0, -1)}`, "ls"]) cmds.add(c)
    }
  }
  const out: Call[] = []
  for (const tool of tools) {
    out.push({ tool })
    if (cmds.size > 0 && /^(Bash|Zed|Write)/.test(tool)) for (const cmd of cmds) out.push({ tool, cmd })
  }
  return out
}
/** The calls the engine asks or refuses that no line asks and no declared gap covers. */
function lost(rules: RulesInput, agent: AgentIdentity, launchers: AgentIdentity[] = []): string[] {
  const t = translateRules({ harness: "claude-code", agent, launchers, rules })
  const wrong: string[] = []
  for (const c of callsOf(rules)) {
    if (want(rules, agent, launchers, c) === "free") continue
    const name = `${c.tool}${c.cmd !== undefined ? ` ${c.cmd}` : ""}`
    if (!t.retainByRules) wrong.push(`${name}: the session does not retain`)
    else if (!t.entries.some(e => lineHits(e, c)) && !declaredGap(t, c)) wrong.push(`${name}: no line asks, no declared gap`)
  }
  return wrong
}

const CORPUS: Array<[string, unknown]> = [
  ["a plain deny", { defaults: { rules: { [`${H}Bash`]: NO_EXC } } }],
  ["a deny with the default exception", { defaults: { rules: { [`${H}Bash`]: "deny" } } }],
  ["an ask", { defaults: { rules: { [`${H}Bash`]: "ask" } } }],
  ["a broad deny, a precise allow", { defaults: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Bash(git status)`]: "allow" } } }],
  ["a broad allow, a precise ask", { defaults: { rules: { [`${H}Bash`]: "allow", [`${H}Bash(rm *)`]: "ask" } } }],
  ["a broad allow, a precise deny", { defaults: { rules: { [`${H}Bash`]: "allow", [`${H}Bash(git push *)`]: NO_EXC } } }],
  ["a deny of a prefix, an allow inside it", { defaults: { rules: { [`${H}mcp__*`]: NO_EXC, [`${H}mcp__srv__ok`]: "allow" } } }],
  ["review: a prefix asked, one nested under the old sample's prefix", { defaults: { rules: { [`${H}mcp__srv__*`]: "ask", [`${H}mcp__srv__z*`]: "allow", [`${H}mcp__srv__zz*`]: "allow" } } }],
  ["review: a command pattern beside a nested one", { defaults: { rules: { [`${H}Bash(git *)`]: NO_EXC, [`${H}Bash(git z*)`]: "allow", [`${H}Bash(git zz*)`]: "allow" } } }],
  ["review: a deny of a short prefix, an allow of a tool under it", { defaults: { rules: { [`${H}R*`]: NO_EXC, [`${H}Read`]: "allow" } } }],
  ["review: a deny of Edit*, Write allowed", { defaults: { rules: { [`${H}Edit*`]: NO_EXC, [`${H}Write`]: "allow" } } }],
  ["review: a short prefix of harness:", { defaults: { rules: { "h*": NO_EXC, [`${H}Read`]: "allow" } } }],
  ["review: a longer short prefix of harness:", { defaults: { rules: { "har*": "ask", [`${H}Read`]: "allow" } } }],
  ["a written star ask and an allow", { defaults: { "*": "ask", rules: { [`${H}Read`]: "allow" } } }],
  ["a written star deny and an allow", { defaults: { "*": "deny", rules: { [`${H}Read`]: "allow" } } }],
  ["review: own allow star over a defaults ask star", { defaults: { "*": "ask" }, agents: { drafter: { "*": "allow" } } }],
  ["review: a launcher's allow star over a defaults deny star", { defaults: { "*": "deny" }, agents: { boss: { "*": "allow" } } }],
  ["review: a group and an agent of the same name", { groups: { drafter: { rules: { [`${H}Read`]: NO_EXC } } }, agents: { drafter: { extends: "group:drafter", rules: { [`${H}Write`]: "ask" } } } }],
  ["defaults deny, the agent allows", { defaults: { rules: { [`${H}Read`]: NO_EXC } }, agents: { drafter: { rules: { [`${H}Read`]: "allow" } } } }],
  ["defaults allow, the agent denies", { defaults: { rules: { [`${H}Read`]: "allow" } }, agents: { drafter: { rules: { [`${H}Read`]: NO_EXC } } } }],
  ["a field rule and an allow", { defaults: { rules: { [`${H}Write`]: "allow", [`${H}Write[path=a.txt]`]: "deny" } } }],
  ["a category deny", { defaults: { rules: { "category:money": "deny", [`${H}Read`]: "allow" } } }],
  ["the daemon's own targets", { defaults: { rules: { "agentproto/config_set": "deny", "app:crm/send_mail": "ask", [`${H}Read`]: "allow" } } }],
  ["an exact command and a prefix of it", { defaults: { rules: { [`${H}Bash(git push)`]: NO_EXC, [`${H}Bash(git push *)`]: "ask" } } }],
  ["Read denied alone", { defaults: { rules: { [`${H}Read`]: NO_EXC } } }],
  ["review 3: a rule of a layer that belongs to nobody of the chain, with a launcher that has no operator", { agents: { other: { rules: { [`${H}Bash`]: NO_EXC, [`${H}Write`]: "ask" } } } }],
]
/** [name, agent, launchers]: a chain with launchers is a launched one. */
const AGENTS: Array<[string, AgentIdentity, AgentIdentity[]]> = [
  ["proved", proved, []], ["unproved", unproved, []], ["unnamed", nobody, []],
  ["proved, launched", proved, [BOSS]], ["unproved, launched", unproved, [BOSS]],
  ["proved, launched by an agent with no operator", proved, [nobody]], ["proved, launched by an operator with no layer", proved, [{ operator: "operator:ghost" }]],
]
const withBoss = (block: unknown, strict: boolean): unknown => ({
  ...(block as object),
  agents: { ...((block as { agents?: object }).agents ?? {}), boss: { rules: strict ? { [`${H}Bash`]: "ask", [`${H}Write`]: NO_EXC } : { [`${H}Bash`]: "allow", [`${H}Write`]: "allow" } } },
})

describe("every call the engine asks or refuses is asked by a line, or declared", () => {
  const cases = CORPUS.flatMap(([name, block]) => AGENTS.map(([who, agent, launchers]) => [`${name} / ${who}`, launchers.length > 0 ? withBoss(block, true) : block, agent, launchers] as const))
  it.each(cases)("%s", (_n, block, agent, launchers) => {
    expect(lost(sealed(block), agent, [...launchers])).toEqual([])
  })

  it("an unsealed block that is stricter, next to a sealed one", () => {
    const rules: RulesInput = { sealed: parseRulesBlock({ defaults: { rules: { [`${H}Read`]: "allow", [`${H}Bash`]: "allow" } } }), unsealed: parseRulesBlock({ defaults: { rules: { [`${H}Bash(rm *)`]: "deny", [`${H}Write`]: "ask", "category:money": "deny" } } }) }
    for (const agent of [proved, unproved, nobody]) expect(lost(rules, agent)).toEqual([])
  })

  // A deterministic generator (fixed seed): layers (defaults, a group of the agent's own name, the agent, its launcher), stars, patterns of every kind,
  // nested prefixes and globs, short prefixes of `harness:`, an unsealed copy, and settings the operator already wrote.
  const rng = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const PATTERNS = [
    ...["Bash", "Read", "Write", "Edit", "Grep", "Glob", "NotebookEdit", "WebFetch", "mcp__srv__ok", "mcp__srv__x", "mcp__srv__zok", "mcp__other__y", "weird.tool",
      "Bash(git status)", "Bash(git push *)", "Bash(rm *)", "Bash(ls*)", "Bash(git push)", "Bash(gitx)", "Bash(*)", "Bash(git *)", "Bash(git z*)", "Bash(git zz*)", "Bash(git zz_sample_7f3a*)",
      "mcp__*", "mcp__srv__*", "mcp__srv__o*", "mcp__srv__z*", "mcp__srv__zz*", "mcp__srv__zz_sample_7f3a*", "We*", "Re*", "R*", "Edit*", "E*", "*",
      "Write[path=a.txt]", "Edit[file_path]"].map(p => (p === "*" ? `${H}*` : `${H}${p}`)),
    "category:money", "agentproto/config_set", "app:crm/send_mail", "harness:codex/Bash", "h*", "ha*", "har*", "harness:*", "harness:cl*", "harness:claude-code*",
  ]
  const DECISIONS: unknown[] = ["allow", "allow", "ask", "ask", "deny", NO_EXC, NO_EXC]
  const layerOf = (r: () => number, n: number): { rules: Record<string, unknown>; "*"?: string } => {
    const rules: Record<string, unknown> = {}
    for (let i = 0; i < n; i += 1) rules[PATTERNS[Math.floor(r() * PATTERNS.length)]!] = DECISIONS[Math.floor(r() * DECISIONS.length)]
    return { rules, ...(r() < 0.25 ? { "*": ["allow", "ask", "deny"][Math.floor(r() * 3)]! } : {}) }
  }
  const IDENTITIES: AgentIdentity[] = [proved, unproved, nobody, BOSS, { operator: "operator:boss", unproved: true }, { operator: "operator:ghost" }, { operator: "operator:other" }, { operator: "operator:lead" }]
  const NAMES = ["Bash", "Read", "Write", "Edit", "Glob", "mcp__srv__ok", "Bash(rm *)", "mcp__*", "*"]
  it("six hundred rule sets, five agents each", () => {
    const r = rng(20261224)
    const failures: string[] = []
    let readable = 0
    for (let n = 0; n < 600; n += 1) {
      const d = layerOf(r, Math.floor(r() * 5))
      const g = layerOf(r, Math.floor(r() * 3))
      const a = layerOf(r, Math.floor(r() * 4))
      const boss = layerOf(r, Math.floor(r() * 3))
      const block = {
        defaults: d,
        ...(r() < 0.5 ? { groups: { drafter: g } } : {}),
        // `other` and `lead` belong to nobody unless the chain names them; `ghost` has no layer at all.
        agents: { drafter: { ...a, ...(r() < 0.5 ? { extends: "group:drafter" } : {}) }, boss, ...(r() < 0.5 ? { other: layerOf(r, 2) } : {}), ...(r() < 0.3 ? { lead: layerOf(r, 2) } : {}) },
      }
      const unsealedBlock = r() < 0.3 ? parseRulesBlock({ defaults: layerOf(r, 2) }) : { state: "absent" as const }
      const rules: RulesInput = { sealed: parseRulesBlock(block), unsealed: unsealedBlock }
      if (rules.sealed.state === "ok") readable += 1
      // The fixed list of chains, and chains drawn at random: an agent and 0 to 3 launchers, each proved, not proved, with no operator, or with an operator no layer names.
      const chain = (): [string, AgentIdentity, AgentIdentity[]] => {
        const pick = (): AgentIdentity => IDENTITIES[Math.floor(r() * IDENTITIES.length)]!
        const launchers = Array.from({ length: Math.floor(r() * 4) }, pick)
        return ["random", pick(), launchers]
      }
      for (const [who, agent, launchers] of [...AGENTS, chain(), chain(), chain(), chain()]) {
        const wrong = lost(rules, agent, launchers).map(w => `${w} [chain ${JSON.stringify([agent, ...launchers])}]`)
        if (wrong.length > 0) failures.push(`#${n} ${who}: ${JSON.stringify(block)} unsealed=${JSON.stringify(unsealedBlock.state === "ok" ? [...unsealedBlock.rules.layers.values()].map(l => l.rules.map(x => `${x.pattern.text}:${x.decision}`)) : "-")} => ${wrong.slice(0, 3).join("; ")}`)
        // Settings the operator already wrote: nothing of them is removed, and every line of ours is there.
        const t = translateRules({ harness: "claude-code", agent, launchers, rules })
        const existing = { deny: [NAMES[Math.floor(r() * NAMES.length)]!], ask: [NAMES[Math.floor(r() * NAMES.length)]!], allow: [NAMES[Math.floor(r() * NAMES.length)]!] }
        const merged = mergeEntries(existing, t)
        if (!existing.deny.every(x => merged.deny.includes(x)) || !existing.ask.every(x => merged.ask.includes(x)) || !existing.allow.every(x => merged.allow.includes(x)) || !t.entries.every(e => merged.ask.includes(e.text))) failures.push(`#${n} ${who}: merge lost a line`)
      }
    }
    expect(readable).toBeGreaterThan(350)
    expect(failures.slice(0, 6)).toEqual([])
    // 600 rule sets x 11 chains (7 fixed + 4 random): more than the default 5 s on a loaded CI shard.
  }, 60_000)
})
