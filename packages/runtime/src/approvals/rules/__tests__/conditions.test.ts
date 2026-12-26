import { describe, expect, it } from "vitest"

import { evaluateCondition, parseCondition, type Facts, type Truth } from "../conditions.js"
import { parseRulesBlock } from "../parse.js"
import { resolvePolicy } from "../resolve.js"
import type { AgentIdentity, RulesInput } from "../types.js"

const PUSH = "harness:cli-agent/Bash"
const shipper: AgentIdentity = { operator: "operator:shipper" }
const onBranch = { field: "git.branch", eq: "main" }

const sealed = (block: unknown): RulesInput => ({ sealed: parseRulesBlock(block), unsealed: { state: "absent" } })
const forAgent = (rules: Record<string, unknown>, extra: Record<string, unknown> = {}): RulesInput => sealed({ agents: { shipper: { rules } }, ...extra })
const run = (rules: RulesInput, command: string, facts?: Facts, agent: AgentIdentity = shipper, launchers: AgentIdentity[] = []) =>
  resolvePolicy({ agent, launchers, rules, call: { target: PUSH, matchString: command, shell: true }, ...(facts ? { facts } : {}) })

/** A leaf of each truth value: `session.task` is never given. */
const LEAF: Record<Truth, unknown> = {
  true: { field: "git.branch", eq: "main" },
  false: { field: "git.branch", eq: "other" },
  unknown: { field: "session.task", eq: "t" },
}
const truthOf = (raw: unknown): Truth => evaluateCondition(parseCondition(raw), { "git.branch": "main" })
const VALUES: Truth[] = ["true", "false", "unknown"]

describe("three values", () => {
  it.each(VALUES.flatMap(a => VALUES.map(b => [a, b] as const)))("allOf and anyOf of %s and %s", (a, b) => {
    const pair = [a, b]
    expect(truthOf({ allOf: [LEAF[a], LEAF[b]] })).toBe(pair.includes("false") ? "false" : pair.includes("unknown") ? "unknown" : "true")
    expect(truthOf({ anyOf: [LEAF[a], LEAF[b]] })).toBe(pair.includes("true") ? "true" : pair.includes("unknown") ? "unknown" : "false")
  })
  it.each([["true", "false"], ["false", "true"], ["unknown", "unknown"]] as const)("not %s is %s", (a, expected) => {
    expect(truthOf({ not: LEAF[a] })).toBe(expected)
  })
  it("reads a missing, null or mistyped fact as unknown, for every operator", () => {
    for (const facts of [{}, { "git.branch": null }, { "git.branch": true }]) {
      for (const op of ["eq", "neq", "contains"]) {
        expect(evaluateCondition(parseCondition({ field: "git.branch", [op]: "main" }), facts)).toBe("unknown")
      }
    }
  })
  it("compares by the type of the fact", () => {
    const facts: Facts = { "git.branch": "release/1", "git.changed_paths": ["a/b"], "git.push_protected": false }
    const at = (raw: unknown) => evaluateCondition(parseCondition(raw), facts)
    expect(at({ field: "git.branch", contains: "release/" })).toBe("true")
    expect(at({ field: "git.branch", neq: "main" })).toBe("true")
    expect(at({ field: "git.changed_paths", contains: "a/b" })).toBe("true")
    expect(at({ field: "git.changed_paths", contains: "a" })).toBe("false")
    expect(at({ field: "git.push_protected", eq: false })).toBe("true")
  })
})

describe("the grammar is closed", () => {
  it.each([
    ["not an object", "x"],
    ["an empty allOf", { allOf: [] }],
    ["an empty anyOf", { anyOf: [] }],
    ["two combinators", { allOf: [onBranch], not: onBranch }],
    ["an unknown key", { ...onBranch, else: 1 }],
    ["two operators", { field: "git.branch", eq: "a", neq: "b" }],
    ["no operator", { field: "git.branch" }],
    ["an unknown fact", { field: "git.remote", eq: "a" }],
    ["a prototype name as fact", { field: "toString", eq: "a" }],
    ["contains on a boolean", { field: "git.push_protected", contains: "a" }],
    ["eq on a list", { field: "git.changed_paths", eq: "a" }],
    ["a string for a boolean", { field: "git.push_protected", eq: "false" }],
    ["a number for a string", { field: "git.branch", eq: 1 }],
    ["an unknown review verdict", { field: "review.verdict", eq: "passed" }],
    ["a nested fault", { not: { anyOf: [onBranch, {}] } }],
  ])("rejects %s", (_name, raw) => {
    expect(() => parseCondition(raw)).toThrow()
  })
  it("rejects a condition that goes too deep", () => {
    let raw: unknown = onBranch
    for (let i = 0; i < 40; i += 1) raw = { not: raw }
    expect(() => parseCondition(raw)).toThrow()
  })
})

describe("resolution with conditions", () => {
  const rules = forAgent({
    [PUSH]: "ask",
    [`${PUSH}(git push*)`]: [
      { decision: "allow", when: { field: "git.push_protected", eq: false } },
      { decision: "ask", when: { field: "git.changed_paths", contains: "release/keys.pub" } },
      "ask",
    ],
  })
  const push = "git push origin HEAD:refs/heads/topic"
  it.each([
    ["a destination that is not protected", { "git.push_protected": false, "git.changed_paths": ["docs/guide.md"] }, "allow"],
    ["changed release keys", { "git.push_protected": false, "git.changed_paths": ["release/keys.pub"] }, "ask"],
    ["a protected destination", { "git.push_protected": true, "git.changed_paths": [] }, "ask"],
    ["an unknown destination", { "git.changed_paths": [] }, "ask"],
    ["no fact at all", undefined, "ask"],
  ] as const)("reference case: %s", (_name, facts, verdict) => {
    expect(run(rules, push, facts).verdict).toBe(verdict)
  })
  it("a false rule is as if not written, a true one passes before the rule without a condition", () => {
    const r = forAgent({ [PUSH]: [{ decision: "deny", when: onBranch }, "allow"] })
    expect(run(r, "ls", { "git.branch": "topic" }).verdict).toBe("allow")
    expect(run(r, "ls", { "git.branch": "main" }).verdict).toBe("deny")
  })
  it("an unknown allow or notify does not apply, and `not` does not open it", () => {
    for (const decision of ["allow", "notify"]) {
      const r = forAgent({ [PUSH]: [{ decision, when: { not: onBranch } }] })
      expect(run(r, "ls").verdict).toBe("ask")
    }
  })
  it("an unknown deny asks the owner alone, not delegable", () => {
    const r = forAgent({ [PUSH]: [{ decision: "deny", when: onBranch }, { decision: "allow" }] }, { defaults: { approver: ["operator://reviewer"] } })
    expect(run(r, "ls")).toMatchObject({ verdict: "ask", responders: [{ who: "owner" }], delegable: false })
  })
  it("an unknown ask keeps its responders", () => {
    const r = forAgent({ [PUSH]: [{ decision: "ask", approver: ["operator://reviewer"], when: onBranch }, "allow"] })
    expect(run(r, "ls")).toMatchObject({ verdict: "ask", responders: [{ who: "operator://reviewer" }], delegable: true })
  })
  it("an unknown ask beside another ask with other responders goes to the owner", () => {
    const r = forAgent({ [PUSH]: [{ decision: "ask", approver: ["operator://a"], when: onBranch }, { decision: "ask", approver: ["operator://b"] }] })
    expect(run(r, "ls")).toMatchObject({ verdict: "ask", responders: [{ who: "owner" }], delegable: false })
  })
  it("a plain deny stays a deny", () => {
    const r = forAgent({ [PUSH]: [{ decision: "ask", when: onBranch }, "deny"] })
    expect(run(r, "ls").verdict).toBe("deny")
  })
  it.each([
    ["its own", { [PUSH]: [{ decision: "deny", exception: "none", when: onBranch }, "allow"] }, {}],
    ["its layer's", { [PUSH]: [{ decision: "deny", when: onBranch }, "allow"] }, { exception: "none" }],
  ])("an unknown deny with %s exception none stays deny", (_name, rules, layer) => {
    const r = sealed({ agents: { shipper: { ...layer, rules } } })
    expect(run(r, "ls")).toMatchObject({ verdict: "deny", exception: "none" })
  })
  it.each([
    ["its own", { decision: "deny", exception: "none", when: onBranch }, {}],
    ["its layer's", { decision: "deny", when: onBranch }, { exception: "none" }],
  ])("an unsealed unknown deny with %s exception none stays deny", (_name, entry, layer) => {
    const rules: RulesInput = {
      sealed: parseRulesBlock({ defaults: { rules: { [PUSH]: "allow" } } }),
      unsealed: parseRulesBlock({ defaults: { ...layer, rules: { [PUSH]: [entry] } } }),
    }
    for (const agent of [shipper, {}]) expect(run(rules, "ls", undefined, agent)).toMatchObject({ verdict: "deny", exception: "none" })
  })
  it("an unidentified agent reads the exception none a layer extends", () => {
    const r = sealed({ groups: { closed: { exception: "none" } }, agents: { shipper: { extends: "closed", rules: { [PUSH]: [{ decision: "deny", when: onBranch }] } } } })
    expect(run(r, "ls", undefined, {}).verdict).toBe("deny")
  })
  it("an unknown rule that would not decide changes nothing", () => {
    const r = forAgent({ [`${PUSH}(git push*)`]: "allow" }, { defaults: { rules: { [PUSH]: [{ decision: "deny", when: onBranch }] } } })
    expect(run(r, "git push").verdict).toBe("allow")
  })
  it("an unknown deny of a launcher is still the owner's alone", () => {
    const r = sealed({
      agents: { shipper: { rules: { [PUSH]: "ask" } }, lead: { rules: { [PUSH]: [{ decision: "deny", when: onBranch }] } } },
    })
    expect(run(r, "ls", undefined, shipper, [{ operator: "operator:lead" }])).toMatchObject({ verdict: "ask", delegable: false })
  })
  it("for an agent nobody can name", () => {
    const of = (entry: unknown) => run(forAgent({ [PUSH]: [entry] }), "ls", undefined, {})
    expect(of({ decision: "deny", when: onBranch }).verdict).toBe("ask")
    expect(of({ decision: "deny", exception: "none", when: onBranch }).verdict).toBe("deny")
    expect(of({ decision: "ask", when: onBranch }).verdict).toBe("ask")
    const held = run(forAgent({ [PUSH]: [{ decision: "deny", when: onBranch }] }), "ls", { "git.branch": "topic" }, {})
    expect(held.ruleIds).toEqual([])
  })
  it("an unsealed conditional rule only tightens", () => {
    const rules: RulesInput = {
      sealed: parseRulesBlock({ defaults: { rules: { [PUSH]: "allow" } } }),
      unsealed: parseRulesBlock({ defaults: { rules: { [PUSH]: [{ decision: "deny", when: onBranch }] } } }),
    }
    expect(run(rules, "ls")).toMatchObject({ verdict: "ask", delegable: false })
    expect(run(rules, "ls", { "git.branch": "topic" }).verdict).toBe("allow")
  })
})

describe("compound commands", () => {
  const r = forAgent({ [PUSH]: [{ decision: "allow", when: onBranch }, "ask"] })
  const facts = { "git.branch": "main" }
  it.each([
    ["ls", "allow"],
    ["ls 2>&1", "allow"],
    ["ls && ls", "ask"],
    ["ls; ls", "ask"],
    ["ls | cat", "ask"],
    ["ls &", "ask"],
    ["ls $(git switch x)", "ask"],
  ])("%s is %s", (command, verdict) => {
    expect(run(r, command, facts).verdict).toBe(verdict)
  })
  it("never reads a push as unprotected in a compound command, the first part included", () => {
    const push = forAgent({ [`${PUSH}(first)`]: [{ decision: "allow", when: { field: "git.push_protected", eq: false } }], [`${PUSH}(second)`]: "allow" })
    const unprotected = { "git.push_protected": false }
    expect(run(push, "first", unprotected).verdict).toBe("allow")
    expect(run(push, "first && second", unprotected).verdict).toBe("ask")
  })
  it("keeps the facts for the first part of a sequence and not of a pipe", () => {
    const deny = forAgent({ [`${PUSH}(first)`]: [{ decision: "allow", when: onBranch }], [`${PUSH}(second)`]: "allow" })
    expect(run(deny, "first && second", facts).verdict).toBe("allow")
    expect(run(deny, "first | second", facts).verdict).toBe("ask")
  })
})

describe("a rule that cannot be read", () => {
  it.each([
    ["an unknown fact", [{ decision: "allow", when: { field: "git.remote", eq: "x" } }]],
    ["a when outside a list", { decision: "allow", when: onBranch }],
    ["an unknown verdict", "maybe"],
    ["an unknown field", { decision: "allow", unless: 1 }],
    ["two rules without a condition", ["allow", "allow"]],
  ])("rejects %s and asks the owner", (_name, value) => {
    const r = forAgent({ [PUSH]: value, "app:tickets/label": "allow" }, { defaults: { "*": "allow" } })
    expect(r.sealed.state === "ok" && r.sealed.rules.rejected.length).toBeGreaterThan(0)
    expect(run(r, "ls")).toMatchObject({ verdict: "ask", responders: [{ who: "owner" }], delegable: false })
    expect(resolvePolicy({ agent: shipper, rules: r, call: { target: "app:tickets/label" } }).verdict).toBe("allow")
  })
  it.each([
    ["a malformed responder", { decision: "ask", approver: ["nobody"] }],
    ["a malformed exception", { decision: "deny", exception: [] }],
    ["a malformed timeout", { decision: "ask", timeoutMs: -1 }],
    ["an empty list", []],
    ["a verdict that is no word", { decision: 1 }],
    ["an entry that is no rule", [1]],
    ["a malformed responder in a list", [{ decision: "ask", approver: ["nobody"], when: onBranch }]],
  ])("keeps the whole block unreadable with %s", (_name, value) => {
    expect(parseRulesBlock({ defaults: { rules: { [PUSH]: value } } }).state).toBe("unreadable")
  })
  it("stays deny where a rejected entry says deny", () => {
    const r = forAgent({ [PUSH]: [{ decision: "deny", when: {} }, "allow"] })
    expect(run(r, "ls").verdict).toBe("deny")
  })
  it("is never looser than without it", () => {
    const r = forAgent({ [PUSH]: [{ decision: "allow", when: {} }, "deny"] })
    expect(run(r, "ls").verdict).toBe("deny")
  })
  it("leaves a pattern that cannot be parsed unreadable", () => {
    expect(parseRulesBlock({ defaults: { rules: { "a*b": "allow" } } }).state).toBe("unreadable")
  })
})
