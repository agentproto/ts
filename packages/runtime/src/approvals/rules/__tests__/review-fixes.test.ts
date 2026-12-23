import { describe, expect, it } from "vitest"

import { agentChainOf } from "../explain.js"
import { stricterUnderDoubt } from "../guard.js"
import { parseRulesBlock } from "../parse.js"
import { resolvePolicy } from "../resolve.js"
import { splitCompound } from "../shell.js"
import type { AgentIdentity, PolicyCall, RulesInput } from "../types.js"

const SH = "agentproto/shell"
const drafter: AgentIdentity = { operator: "operator:drafter" }
const sealedOnly = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const unsealedOnly = (block: unknown): RulesInput => ({ sealed: { state: "absent" }, unsealed: parseRulesBlock(block) })
const run = (rules: RulesInput, call: PolicyCall, agent: AgentIdentity = drafter) => resolvePolicy({ agent, rules, call })
const allowEcho = sealedOnly({ defaults: { "*": "ask", rules: { [`${SH}(echo *)`]: "allow" } } })
const shell = (matchString: string): PolicyCall => ({ target: SH, shell: true, matchString })

describe("shell text the scan cannot follow sets doubt (a text pattern never loosens it)", () => {
  it.each([
    ["ANSI-C quoting", "echo $'\\'' ; rm -rf x #'"],
    ["locale quoting", 'echo $"a" ; rm -rf x #"'],
    ["a comment hiding an apostrophe", "echo a # it's\nrm -rf x # '"],
    ["a comment at the start", "# note\nrm -rf x"],
    ["a descriptor redirection that writes a file", "echo a >&2foo"],
    ["a redirection to a name", "echo a >&file"],
    ["an input descriptor that is not a copy", "cat <&3x"],
  ])("%s", (_name, command) => {
    expect(splitCompound(command).doubt).toBe(true)
    expect(run(allowEcho, shell(command)).verdict).toBe("ask")
  })
  it("still reads plain descriptor copies, hash signs inside words and $# as certain", () => {
    for (const command of ["make 2>&1", "make >&2", "make 2>&-", "echo a >&2; echo b", "echo a#b", "echo $#", "cat <&3"]) {
      expect(splitCompound(command).doubt, command).toBe(false)
    }
  })
  it("lets a plain echo through", () => {
    expect(run(allowEcho, shell("echo a")).verdict).toBe("allow")
  })
})

describe("the doubt guard never drops a strict answer", () => {
  it("an unsealed ask by glob still asks when the command cannot be read and there is no seal", () => {
    const rules = unsealedOnly({ defaults: { rules: { [`${SH}(rm *)`]: "ask" } } })
    const res = run(rules, shell("rm -rf x $(id)"))
    expect(res).toMatchObject({ verdict: "ask", source: "unsealed-stricter", doubt: true })
  })
  it("an unsealed deny by glob still denies", () => {
    const rules = unsealedOnly({ defaults: { rules: { [`${SH}(rm *)`]: "deny" } } })
    expect(run(rules, shell("rm -rf x > out")).verdict).toBe("deny")
  })
  it("the automatic review's repro: no seal, a glob deny, command substitution", () => {
    const rules = unsealedOnly({ defaults: { rules: { "agentproto/shell(rm *)": "deny" } } })
    expect(run(rules, { target: "agentproto/shell", shell: true, matchString: "rm -rf x $(id)" })).toMatchObject({
      verdict: "deny", source: "unsealed-stricter",
    })
  })
})

describe("the doubt guard runs when the glob answer was discarded", () => {
  it("a glob allow competing with a non-glob deny, no seal, command substitution", () => {
    const rules = unsealedOnly({ defaults: { rules: { "agentproto/shell(rm *)": "allow", "agentproto/*": "deny" } } })
    expect(run(rules, shell("rm -rf x $(id)"))).toMatchObject({ verdict: "deny", source: "unsealed-stricter" })
  })
  it("a command that can be read still lets the more precise glob allow decide", () => {
    const rules = unsealedOnly({ defaults: { rules: { "agentproto/shell(rm *)": "allow", "agentproto/*": "deny" } } })
    expect(run(rules, shell("rm -rf x"))).toMatchObject({ verdict: undefined, source: "current-path" })
  })
})

describe("stricterUnderDoubt: every combination", () => {
  const states = [undefined, "allow", "ask", "deny"] as const
  const rank = { allow: 0, ask: 1, deny: 2 } as const
  const wrap = (v: (typeof states)[number], tag: string) => (v === undefined ? undefined : { verdict: v, tag })
  for (const a of states) {
    for (const w of states) {
      it(`answer ${a ?? "undefined"}, without ${w ?? "undefined"}`, () => {
        const result = stricterUnderDoubt(wrap(a, "answer"), wrap(w, "without"))
        if (a === undefined && w === undefined) return expect(result).toBeUndefined()
        const expected = a === undefined ? w! : w === undefined ? a : rank[a] >= rank[w] ? a : w
        expect(result?.verdict).toBe(expected)
        // on equal strictness the answer with the rules wins
        if (a !== undefined && w !== undefined && a === w) expect(result?.tag).toBe("answer")
      })
    }
  }
})

describe("only a verified category loosens", () => {
  const rules = sealedOnly({ defaults: { "*": "ask", rules: { "category:read": "allow" } } })
  it("an absent verification reads as declared only", () => {
    expect(run(rules, { target: "app:a/b", category: "read" }).verdict).toBe("ask")
    expect(run(rules, { target: "app:a/b", category: "read", categoryVerified: false }).verdict).toBe("ask")
    expect(run(rules, { target: "app:a/b", category: "read", categoryVerified: true }).verdict).toBe("allow")
  })
})

describe("a launcher chain cut short counts as an unidentified launcher", () => {
  const rows: Record<string, { operator?: string; parentSessionId?: string }> = {}
  for (let i = 0; i < 20; i += 1) rows[`s${i}`] = { operator: `operator:a${i}`, parentSessionId: i < 19 ? `s${i + 1}` : undefined }
  it("too deep", () => {
    const { launchers } = agentChainOf("s0", id => rows[id])
    expect(launchers).toHaveLength(17)
    expect(launchers.at(-1)).toEqual({})
  })
  it("a cycle", () => {
    const cyclic = { a: { operator: "operator:a", parentSessionId: "b" }, b: { operator: "operator:b", parentSessionId: "a" } }
    const { launchers } = agentChainOf("a", id => cyclic[id as "a" | "b"])
    expect(launchers.at(-1)).toEqual({})
  })
  it("a whole chain is left alone", () => {
    const { launchers } = agentChainOf("s17", id => rows[id])
    expect(launchers).toHaveLength(2)
    expect(launchers.every(l => l.operator !== undefined)).toBe(true)
  })
  it("the added link makes the answer at least as strict as the unidentified one", () => {
    const rules = sealedOnly({ agents: { a0: { rules: { "app:a/b": "allow" } }, other: { rules: { "app:a/b": "deny" } } } })
    const { agent, launchers } = agentChainOf("s0", id => rows[id])
    expect(resolvePolicy({ agent, launchers, rules, call: { target: "app:a/b" } }).verdict).toBe("deny")
  })
})

describe("an agent key must be the operator reference without its scheme", () => {
  it.each(["operator://drafter", "operator:drafter", "Drafter", "a b", "1x"])("refuses %s and names it", key => {
    const parsed = parseRulesBlock({ agents: { [key]: { rules: { "app:a/b": "deny" } } } })
    expect(parsed.state).toBe("unreadable")
    expect(parsed.state === "unreadable" && parsed.reason).toContain(`"${key}"`)
  })
  it("accepts a slug and a slug with its workspace", () => {
    expect(parseRulesBlock({ agents: { drafter: {}, "mailer@acme/ops": {} } }).state).toBe("ok")
  })
  it("a block with such a key asks the owner instead of silently doing nothing", () => {
    const res = run(unsealedOnly({ agents: { "operator://drafter": { rules: { "app:a/b": "deny" } } } }), { target: "app:a/b" })
    expect(res).toMatchObject({ verdict: "ask", responders: [{ who: "owner" }] })
  })
})

describe("a sealed rule applied to an unidentified agent is reported as sealed", () => {
  const block = { agents: { drafter: { rules: { "app:a/b": "deny" } } } }
  it("sealed", () => {
    expect(run(sealedOnly(block), { target: "app:a/b" }, {})).toMatchObject({ verdict: "deny", source: "sealed", origin: { kind: "unidentified" } })
  })
  it("unsealed", () => {
    expect(run(unsealedOnly(block), { target: "app:a/b" }, {})).toMatchObject({ verdict: "deny", source: "unsealed-stricter" })
  })
})

describe("source does not depend on the order of the subjects", () => {
  const rules: RulesInput = {
    sealed: parseRulesBlock({ defaults: { rules: { "app:a/x": "ask", "app:a/y": "allow" } } }),
    unsealed: parseRulesBlock({ defaults: { rules: { "app:a/y": "ask" } } }),
  }
  const X = { target: "app:a/x" }
  const Y = { target: "app:a/y" }
  it.each([
    ["sealed first", X, Y],
    ["unsealed first", Y, X],
  ])("a sealed and an unsealed answer that tie: %s", (_n, first, second) => {
    const res = run(rules, { ...first, subjects: [second] })
    expect(res).toMatchObject({ verdict: "ask", source: "sealed" })
    expect(res.origins.map(o => o.copy).sort()).toEqual(["sealed", "unsealed"])
  })
  it("every retained answer unsealed: unsealed-stricter, whatever the order", () => {
    const only: RulesInput = { sealed: { state: "absent" }, unsealed: parseRulesBlock({ defaults: { rules: { "app:a/x": "ask", "app:a/y": "ask" } } }) }
    for (const call of [{ ...X, subjects: [Y] }, { ...Y, subjects: [X] }]) {
      const res = run(only, call)
      expect(res).toMatchObject({ verdict: "ask", source: "unsealed-stricter" })
      expect(res.origins.every(o => o.copy === "unsealed")).toBe(true)
    }
  })
  it("a strictly stricter unsealed answer wins alone and is reported unsealed", () => {
    const res = run({ ...rules, unsealed: parseRulesBlock({ defaults: { rules: { "app:a/y": "deny" } } }) }, { ...X, subjects: [Y] })
    expect(res).toMatchObject({ verdict: "deny", source: "unsealed-stricter" })
  })
})
