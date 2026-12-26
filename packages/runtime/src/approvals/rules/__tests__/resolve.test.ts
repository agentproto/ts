import { describe, expect, it } from "vitest"

import { parsePattern } from "../pattern.js"
import { parseRulesBlock } from "../parse.js"
import { resolvePolicy } from "../resolve.js"
import { splitCompound } from "../shell.js"
import { withLegacyModes } from "../legacy.js"
import type { AgentIdentity, PolicyCall, RulesInput, RulesState } from "../types.js"

const state = (block: unknown): RulesState => parseRulesBlock(block)
const sealedOnly = (block: unknown): RulesInput => ({ sealed: state(block), unsealed: { state: "absent" } })
const none: RulesInput = { sealed: { state: "absent" }, unsealed: { state: "absent" } }
const drafter = { operator: "operator:drafter" }
const mailer = { operator: "operator:mailer" }
const SEND = "app:crm/send_mail"

function run(rules: RulesInput, call: Partial<PolicyCall> & { target: string }, agent: AgentIdentity = drafter, launchers: AgentIdentity[] = []) {
  return resolvePolicy({ agent, launchers, rules, call })
}

describe("patterns", () => {
  it("computes the precision tuple (T, L, F, G, N)", () => {
    expect(parsePattern("app:crm/send_mail").precision).toEqual([4, 17, 0, 0, 0])
    expect(parsePattern("app:crm/*").precision).toEqual([3, 8, 0, 0, 0])
    expect(parsePattern("category:money").precision).toEqual([2, 0, 0, 0, 0])
    expect(parsePattern("*").precision).toEqual([1, 0, 0, 0, 0])
    expect(parsePattern("app:crm/send_mail[audience=internal]").precision).toEqual([4, 17, 2, 0, 0])
    expect(parsePattern("app:crm/send_mail[audience]").precision[2]).toBe(1)
    expect(parsePattern("agentproto/shell(gh pr merge *)").precision).toEqual([4, 16, 0, 1, 12])
    expect(parsePattern("agentproto/shell(ls)").precision).toEqual([4, 16, 0, 2, 2])
  })
  it("keeps a pattern of an unknown space as written but not understood", () => {
    expect(parsePattern("zzz:thing/x").understood).toBe(false)
  })
  it("refuses a malformed pattern", () => {
    for (const bad of ["a*b", "category:", "app:crm/x(unclosed", "app:crm/x[f", "agentproto/x(a*b)"]) {
      expect(() => parsePattern(bad)).toThrow()
    }
  })
})

describe("reading a block", () => {
  it("reads the example of the spec", () => {
    const s = state({
      defaults: { "*": "ask", approver: ["operator://crm-reviewer", "owner"], rules: { "app:crm/read_*": "allow", "category:money": { decision: "ask", approver: ["owner"] } } },
      agents: {
        drafter: { rules: { [SEND]: { decision: "deny", exception: ["operator://crm-reviewer", "owner"] } } },
        mailer: { extends: "defaults", rules: { "app:crm/send_mail[audience=internal]": "allow" } },
      },
    })
    expect(s.state).toBe("ok")
  })
  it.each([
    ["delegate in a group", { defaults: { approver: [{ all: ["owner", "delegate"] }] } }],
    ["a nested group", { defaults: { approver: [{ all: ["owner", { all: ["owner"] }] }] } }],
    ["an empty group", { defaults: { approver: [{ all: [] }] } }],
    ["a cycle", { agents: { a: { extends: "b" }, b: { extends: "a" } } }],
    ["extends of an unknown layer", { agents: { a: { extends: "nope" } } }],
    ["defaults that extends", { defaults: { extends: "x" } }],
    ["an unknown field", { defaults: { rulez: {} } }],
    ["not an object", ["allow"]],
    ["a bad timeout", { defaults: { approver: [{ who: "owner", timeoutMs: -1 }] } }],
  ])("is unreadable with %s", (_name, block) => {
    expect(state(block).state).toBe("unreadable")
  })
  it("rejects a rule with a bad verdict alone", () => {
    const s = state({ defaults: { rules: { "app:crm/x": "maybe", "app:crm/y": "allow" } } })
    expect(s.state === "ok" && s.rules.rejected).toHaveLength(1)
  })
  it("refuses a chain deeper than five and accepts five", () => {
    const chain = (n: number) => {
      const agents: Record<string, unknown> = {}
      for (let i = 0; i < n; i += 1) agents[`a${i}`] = i === n - 1 ? {} : { extends: `a${i + 1}` }
      return { agents }
    }
    // a0 -> a1 -> a2 -> a3 -> a4 -> (implicit defaults) is five hops
    expect(state(chain(5)).state).toBe("ok")
    expect(state(chain(6)).state).toBe("unreadable")
  })
})

describe("the five steps", () => {
  const block = {
    defaults: {
      "*": "deny",
      approver: ["operator://reviewer", "owner"],
      rules: { "app:crm/*": "ask", "app:crm/read_*": "allow", "category:money": "deny" },
    },
    agents: {
      drafter: { rules: { [SEND]: { decision: "deny", exception: "none" }, "app:crm/*": "allow" } },
      mailer: { extends: "defaults", rules: { "app:crm/send_mail[audience=internal]": "allow" } },
      bare: { "*": "allow" },
    },
  }
  const rules = sealedOnly(block)

  it("step 1: an explicit denial is final, and an unknown space is refused", () => {
    const r = run(rules, { target: SEND, explicitDenial: { source: "aip42" } })
    expect(r).toMatchObject({ verdict: "deny", final: true, refusal: "explicit_denial", step: 1 })
    const u = run(rules, { target: "zzz:x/y" })
    expect(u).toMatchObject({ verdict: "deny", final: true, refusal: "unknown_space" })
    expect(run(rules, { target: SEND, subjects: [{ target: "zzz:x/y" }] }).refusal).toBe("unknown_space")
  })
  it("step 3: the nearest layer wins, then the most precise pattern", () => {
    expect(run(rules, { target: SEND }, drafter)).toMatchObject({ verdict: "deny", rule: `drafter:${SEND}`, reason: "agent-rule", exception: "none" })
    expect(run(rules, { target: "app:crm/read_all" }, drafter)).toMatchObject({ verdict: "allow", rule: "drafter:app:crm/*" })
    expect(run(rules, { target: "app:crm/read_all" }, mailer)).toMatchObject({ verdict: "allow", rule: "defaults:app:crm/read_*", reason: "shared-rule" })
  })
  it("a rule of agent X has no effect on agent Y", () => {
    expect(run(rules, { target: SEND }, { operator: "operator:other" })).toMatchObject({ verdict: "ask", rule: "defaults:app:crm/*" })
    expect(run(rules, { target: SEND }, mailer)).toMatchObject({ verdict: "ask" })
  })
  it("a field pattern needs the field", () => {
    expect(run(rules, { target: SEND, input: { audience: "internal" } }, mailer)).toMatchObject({ verdict: "allow", rule: `mailer:${SEND}[audience=internal]` })
    expect(run(rules, { target: SEND, input: { audience: "external" } }, mailer).verdict).toBe("ask")
    expect(run(rules, { target: SEND, input: {} }, mailer).verdict).toBe("ask")
    // a field named like an Object.prototype member is not "present"
    expect(run(rules, { target: SEND, input: Object.create({ audience: "internal" }) }, mailer).verdict).toBe("ask")
  })
  it("step 4 and 5: declared default before '*', then ask when nothing says", () => {
    const t = "app:other/tool"
    expect(run(rules, { target: t, declaredDefault: "auto" }, { operator: "operator:other" })).toMatchObject({ verdict: "allow", reason: "declared-default" })
    expect(run(rules, { target: t, declaredDefault: "always" }, { operator: "operator:other" }).verdict).toBe("ask")
    expect(run(rules, { target: t, declaredDefault: "on-mutate", mutates: false }, { operator: "operator:other" }).verdict).toBe("allow")
    expect(run(rules, { target: t, declaredDefault: "on-mutate", mutates: true }, { operator: "operator:other" }).verdict).toBe("ask")
    expect(run(rules, { target: t, declaredDefault: "on-mutate" }, { operator: "operator:other" }).verdict).toBe("ask")
    expect(run(rules, { target: t, declaredDefault: "policy:x" }, { operator: "operator:other" }).verdict).toBe("ask")
    expect(run(rules, { target: t }, { operator: "operator:other" })).toMatchObject({ verdict: "deny", reason: "no-rule", step: 5 })
    expect(run(rules, { target: t }, { operator: "operator:bare" }).verdict).toBe("allow")
    expect(run(sealedOnly({}), { target: t }).verdict).toBe("ask")
  })
  it("a named policy default reads the policy verdict", () => {
    const r = resolvePolicy({ agent: drafter, rules, call: { target: "app:other/tool", declaredDefault: "policy:p" }, deps: { policyVerdict: ref => (ref === "p" ? "deny" : undefined) } })
    expect(r.verdict).toBe("deny")
  })
  it("responders come from the rule, then the layer, else the owner", () => {
    expect(run(rules, { target: SEND }, { operator: "operator:other" }).responders).toEqual([{ who: "operator://reviewer" }, { who: "owner" }])
    expect(run(sealedOnly({ defaults: { rules: { "app:a/b": "ask" } } }), { target: "app:a/b" }).responders).toEqual([{ who: "owner" }])
    expect(run(rules, { target: "app:crm/read_x" }).responders).toEqual([])
  })
  it("a declared-only category never loosens", () => {
    const r = sealedOnly({ defaults: { "*": "ask", rules: { "category:read": "allow" } } })
    expect(run(r, { target: "app:a/b", category: "read", categoryVerified: true }).verdict).toBe("allow")
    expect(run(r, { target: "app:a/b", category: "read", categoryVerified: false }).verdict).toBe("ask")
  })
  it("a target the rules cannot name only meets steps 4 and 5", () => {
    const r = sealedOnly({ defaults: { "*": "ask", rules: { "*": "allow" } } })
    expect(run(r, { target: "app:a/b" }).verdict).toBe("allow")
    expect(run(r, { target: "a/b(c)" }).verdict).toBe("ask")
  })
})

describe("equal precision", () => {
  it("deny beats ask beats allow", () => {
    const r = sealedOnly({ defaults: { rules: { "app:a/b[x=1]": "allow", "app:a/b[x]": "deny" } } })
    // different precision: the field value is more precise
    expect(run(r, { target: "app:a/b", input: { x: 1 } }).verdict).toBe("allow")
    expect(run(r, { target: "app:a/b", input: { x: 2 } }).verdict).toBe("deny")
  })
  it("a wide pattern against a precise one: the precise one decides inside a layer", () => {
    const r = sealedOnly({ defaults: { rules: { "app:a/*": "deny", "app:a/b": "allow" } } })
    expect(run(r, { target: "app:a/b" }).verdict).toBe("allow")
  })
  it("a nearer layer wins over a more precise farther one", () => {
    const r = sealedOnly({ defaults: { rules: { "app:a/b": "deny" } }, agents: { drafter: { rules: { "app:a/*": "allow" } } } })
    expect(run(r, { target: "app:a/b" }).verdict).toBe("allow")
  })
})

describe("an agent the daemon cannot name", () => {
  const r = sealedOnly({
    defaults: { "*": "allow", approver: ["operator://reviewer"], rules: { "app:a/b": "allow" } },
    agents: { strict: { rules: { "app:a/b": { decision: "deny", exception: "none" } } }, soft: { rules: { "app:a/b": "ask" } } },
  })
  it("takes the strictest rule of any layer, owner only, never delegable", () => {
    const res = run(r, { target: "app:a/b" }, {})
    expect(res).toMatchObject({ verdict: "deny", identified: false, delegable: false, exception: "none", responders: [{ who: "owner" }] })
  })
  it("never beats what an identified agent without a layer would get", () => {
    const only = sealedOnly({ defaults: { rules: { "app:a/b": "deny" } }, agents: { x: { rules: { "app:a/b": "allow" } } } })
    expect(run(only, { target: "app:a/b" }, {}).verdict).toBe("deny")
  })
  it("a lost identity never returns a right that was withdrawn", () => {
    const withdrawn = sealedOnly({ agents: { drafter: { rules: { [SEND]: "deny" } }, mailer: { rules: { [SEND]: "allow" } } } })
    expect(run(withdrawn, { target: SEND }, mailer).verdict).toBe("allow")
    expect(run(withdrawn, { target: SEND }, {}).verdict).toBe("deny")
  })
})

describe("sub-agents", () => {
  const r = sealedOnly({ agents: { lead: { rules: { [SEND]: "deny" } }, worker: { rules: { [SEND]: "allow" } } } })
  it("never obtain more than their launcher holds", () => {
    const res = run(r, { target: SEND }, { operator: "operator:worker" }, [{ operator: "operator:lead" }])
    expect(res).toMatchObject({ verdict: "deny", rule: `lead:${SEND}` })
  })
  it("use the layers of the launcher when their own role has none", () => {
    const res = run(r, { target: SEND }, { operator: "operator:nobody" }, [{ operator: "operator:lead" }])
    expect(res.verdict).toBe("deny")
  })
  it("an unidentified launcher counts as unidentified", () => {
    const res = run(r, { target: SEND }, { operator: "operator:worker" }, [{}])
    expect(res.verdict).toBe("deny")
  })
  it("keeps the sub-agent's rule on equal verdicts", () => {
    const eq = sealedOnly({ agents: { lead: { rules: { [SEND]: { decision: "ask", approver: ["owner"] } } }, worker: { rules: { [SEND]: { decision: "ask", approver: ["supervisor"] } } } } })
    expect(run(eq, { target: SEND }, { operator: "operator:worker" }, [{ operator: "operator:lead" }]).rule).toBe(`worker:${SEND}`)
  })
})

describe("unreadable and absent", () => {
  it("without any block or seal the answer is today's path", () => {
    expect(run(none, { target: SEND })).toMatchObject({ verdict: undefined, source: "current-path" })
    expect(run(none, { target: SEND }, {})).toMatchObject({ verdict: undefined, source: "current-path" })
  })
  it("a refusal still holds without a block", () => {
    expect(run(none, { target: SEND, explicitDenial: { source: "harness" } }).verdict).toBe("deny")
  })
  it("an unreadable sealed block asks the owner", () => {
    const res = run({ sealed: { state: "unreadable", reason: "x" }, unsealed: { state: "absent" } }, { target: SEND })
    expect(res).toMatchObject({ verdict: "ask", source: "unreadable", responders: [{ who: "owner" }], delegable: false })
  })
  it("an unreadable block without a seal asks the owner", () => {
    expect(run({ sealed: { state: "absent" }, unsealed: state({ nope: 1 }) }, { target: SEND })).toMatchObject({ verdict: "ask", responders: [{ who: "owner" }] })
  })
  it("an unreadable unsealed block next to a seal changes nothing", () => {
    const sealed = state({ defaults: { rules: { [SEND]: "allow" } } })
    const res = run({ sealed, unsealed: state({ nope: 1 }) }, { target: SEND })
    expect(res).toMatchObject({ verdict: "allow", source: "sealed" })
  })
})

describe("the unsealed block can only tighten", () => {
  const sealed = state({ defaults: { "*": "allow", approver: ["operator://reviewer"], rules: { "app:crm/*": { decision: "deny", exception: ["operator://reviewer"] } } } })
  const input = (unsealed: unknown): RulesInput => ({ sealed, unsealed: state(unsealed) })

  it("an unsealed ask on a precise target never wins over a sealed deny on a wide one", () => {
    const res = run(input({ defaults: { rules: { [SEND]: "ask" } } }), { target: SEND })
    expect(res).toMatchObject({ verdict: "deny", source: "sealed", rule: "defaults:app:crm/*" })
  })
  it("an unsealed allow loosens nothing", () => {
    const res = run(input({ defaults: { rules: { [SEND]: "allow", "app:crm/*": "allow" } } }), { target: SEND })
    expect(res).toMatchObject({ verdict: "deny", source: "sealed" })
  })
  it("a stricter unsealed rule wins and the owner answers, with the default exception", () => {
    const res = run(input({ defaults: { rules: { "app:mail/send": { decision: "deny", approver: ["operator://x"], exception: ["operator://x"], timeoutMs: 5 } } } }), { target: "app:mail/send" })
    expect(res).toMatchObject({ verdict: "deny", source: "unsealed-stricter", delegable: false, responders: [{ who: "owner" }], exception: [{ who: "owner" }] })
    expect(res.timeoutMs).toBeUndefined()
    const ask = run(input({ defaults: { rules: { "app:mail/send": { decision: "ask", approver: ["delegate"] } } } }), { target: "app:mail/send" })
    expect(ask).toMatchObject({ verdict: "ask", source: "unsealed-stricter", responders: [{ who: "owner" }], delegable: false })
  })
  it("an equal verdict is not strictly stricter: the sealed copy answers", () => {
    const res = run(input({ defaults: { rules: { "app:crm/*": { decision: "deny", exception: "none" } } } }), { target: SEND })
    expect(res.exception).toEqual([{ who: "operator://reviewer" }])
  })
  it("its '*', its declared-default and a lone '*' pattern are never read", () => {
    const loud = { defaults: { "*": "deny", rules: { "*": "deny" } } }
    expect(run(input(loud), { target: "app:other/tool", declaredDefault: "auto" }).verdict).toBe("allow")
    expect(run({ sealed: { state: "absent" }, unsealed: state(loud) }, { target: "app:other/tool" })).toMatchObject({ verdict: undefined, source: "current-path" })
  })
  it("without a seal, an unsealed rule that names the call tightens it", () => {
    const res = run({ sealed: { state: "absent" }, unsealed: state({ defaults: { rules: { "app:mail/send": "ask" } } }) }, { target: "app:mail/send" })
    expect(res).toMatchObject({ verdict: "ask", source: "unsealed-stricter", responders: [{ who: "owner" }] })
    const open = run({ sealed: { state: "absent" }, unsealed: state({ defaults: { rules: { "app:mail/send": "allow" } } }) }, { target: "app:mail/send" })
    expect(open.source).toBe("current-path")
  })
  it("an unsealed rule of agent X does not touch agent Y", () => {
    const u = { sealed: { state: "absent" } as RulesState, unsealed: state({ agents: { drafter: { rules: { "app:a/b": "deny" } } } }) }
    expect(run(u, { target: "app:a/b" }, mailer).source).toBe("current-path")
    expect(run(u, { target: "app:a/b" }, drafter).verdict).toBe("deny")
  })
})

describe("several subjects", () => {
  const r = sealedOnly({ defaults: { "*": "allow", approver: ["owner"], rules: { "app:crm/send_mail": "allow", "app:crm/vault": { decision: "ask", approver: ["operator://a"] }, "category:money": { decision: "ask", approver: ["operator://b"] } } } })
  it("keeps the strictest and lists the rule of each subject when all allow", () => {
    const all = run(sealedOnly({ defaults: { rules: { "app:a/x": "allow", "app:a/y": "allow" } } }), { target: "app:a/x", subjects: [{ target: "app:a/y" }, { target: "app:a/x" }] })
    expect(all.ruleIds).toEqual(["defaults:app:a/x", "defaults:app:a/y"])
    const res = run(r, { target: SEND, subjects: [{ target: "app:crm/vault" }] })
    expect(res).toMatchObject({ verdict: "ask", rule: "defaults:app:crm/vault", responders: [{ who: "operator://a" }] })
  })
  it("equal strictness with different responders goes to the owner and lists every rule", () => {
    const res = run(r, { target: "app:crm/vault", subjects: [{ target: "app:x/y", category: "money", categoryVerified: true }] })
    expect(res.verdict).toBe("ask")
    expect(res.responders).toEqual([{ who: "owner" }])
    expect(res.ruleIds).toEqual(["defaults:app:crm/vault", "defaults:category:money"])
  })
  it("a deny exception becomes none when a retained rule says none", () => {
    const d = sealedOnly({ defaults: { rules: { "app:a/x": { decision: "deny", exception: "none" }, "app:a/y": { decision: "deny", exception: ["operator://r"] } } } })
    expect(run(d, { target: "app:a/x", subjects: [{ target: "app:a/y" }] }).exception).toBe("none")
  })
})

describe("compound commands", () => {
  const SH = "agentproto/shell"
  const base = { target: SH, shell: true }
  const r = sealedOnly({ defaults: { "*": "ask", rules: { [`${SH}(git status*)`]: "allow", [`${SH}(rm *)`]: "deny", [SH]: "ask" } } })
  it("splits at the separators and takes the strictest part", () => {
    expect(splitCompound("a;b&&c||d|e&f\ng").parts).toEqual(["a", "b", "c", "d", "e", "f", "g"])
    expect(run(r, { ...base, matchString: "git status" }).verdict).toBe("allow")
    expect(run(r, { ...base, matchString: "git status && rm -rf x" }).verdict).toBe("deny")
    expect(run(r, { ...base, matchString: "git status; ls" }).verdict).toBe("ask")
  })
  it("does not split inside quotes", () => {
    expect(splitCompound(`echo "a; b" 'c && d'`)).toEqual({ parts: [`echo "a; b" 'c && d'`], doubt: false })
  })
  it("keeps a descriptor duplication whole", () => {
    expect(splitCompound("make 2>&1")).toEqual({ parts: ["make 2>&1"], doubt: false })
  })
  it.each([
    ["a command substitution", "git status $(rm -rf /)"],
    ["a backtick", "git status `id`"],
    ["a redirection into a file", "git status > /tmp/x"],
    ["a here-document", "git status <<EOF"],
    ["a here-string", "git status <<< x"],
    ["an unbalanced quote", "git status 'x"],
    ["a subshell", "(git status)"],
    ["a process substitution", "git status <(id)"],
    ["a line continuation", "git status \\\nrm x"],
  ])("with %s a text pattern never loosens", (_n, command) => {
    expect(splitCompound(command).doubt).toBe(true)
    const res = run(r, { ...base, matchString: command })
    // without the glob rules the call reads the target rule: ask
    expect(res.verdict).not.toBe("allow")
    expect(res.doubt).toBe(true)
  })
  it("a text pattern that tightens still tightens under doubt", () => {
    expect(run(r, { ...base, matchString: "rm -rf x $(id)" }).verdict).toBe("deny")
  })
  it("a target with no match string never matches a glob", () => {
    expect(run(r, { target: SH }).verdict).toBe("ask")
  })
})

describe("older settings", () => {
  const modes = { "app:crm/send_mail": { mode: "approve", approver: "agent" }, "app:crm/read": { mode: "auto" }, "app:x/y": { mode: "bypass" }, "app:z/z": { mode: "human" } }
  const parsed = parseRulesBlock({ defaults: { rules: { "app:x/y": "deny" } } })
  if (parsed.state !== "ok") throw new Error("setup")
  const rules = withLegacyModes(parsed.rules, modes)
  const input: RulesInput = { sealed: { state: "ok", rules }, unsealed: { state: "absent" } }
  it("reads tools.modes as common rules", () => {
    expect(run(input, { target: "app:crm/send_mail" })).toMatchObject({ verdict: "ask", responders: [{ who: "delegate" }] })
    expect(run(input, { target: "app:crm/read" }).verdict).toBe("allow")
    expect(run(input, { target: "app:z/z" }).verdict).toBe("ask")
  })
  it("a rule written for the same pattern wins over the old setting", () => {
    expect(run(input, { target: "app:x/y" }).verdict).toBe("deny")
  })
})

describe("where the winning rule comes from (typed origin)", () => {
  const rules = sealedOnly({
    defaults: { "*": "allow", rules: { "app:d/tool": "allow" } },
    groups: { team: { rules: { "app:g/tool": "allow" } } },
    agents: {
      drafter: { extends: "team", rules: { "app:own/tool": "allow" } },
      reader: { "*": "allow" },
    },
  })
  const origin = (call: string, agent: AgentIdentity = drafter, launchers: AgentIdentity[] = []) =>
    run(rules, { target: call }, agent, launchers)

  it("tells the agent's own rule, an extended layer, the defaults and '*' apart", () => {
    expect(origin("app:own/tool")).toMatchObject({ verdict: "allow", origin: { kind: "agent-layer", layer: "drafter" } })
    expect(origin("app:g/tool")).toMatchObject({ verdict: "allow", origin: { kind: "extended-layer", layer: "team", layerKind: "group" } })
    expect(origin("app:d/tool")).toMatchObject({ verdict: "allow", origin: { kind: "defaults" } })
    expect(origin("app:x/other")).toMatchObject({ verdict: "allow", origin: { kind: "star", layer: "defaults" } })
    expect(origin("app:x/other", { operator: "operator:reader" })).toMatchObject({ origin: { kind: "star", layer: "reader" } })
  })
  it("a declared default, a missing '*' and a legacy setting have their own origin", () => {
    const bare = sealedOnly({})
    expect(run(bare, { target: "app:x/y", declaredDefault: "auto" }).origin).toMatchObject({ kind: "declared-default", copy: "sealed" })
    expect(run(bare, { target: "app:x/y" }).origin).toMatchObject({ kind: "star", copy: "sealed" })
    const parsed = parseRulesBlock({})
    if (parsed.state !== "ok") throw new Error("setup")
    const legacy: RulesInput = { sealed: { state: "ok", rules: withLegacyModes(parsed.rules, { "app:x/y": { mode: "auto" } }) }, unsealed: { state: "absent" } }
    expect(run(legacy, { target: "app:x/y" }).origin).toMatchObject({ kind: "legacy-setting", copy: "sealed" })
  })
  it("the same agent on another tool does not get the own-rule origin", () => {
    expect(origin("app:own/other").origin.kind).toBe("star")
  })
  it("another agent on the same tool does not get the agent's rule", () => {
    const other = origin("app:own/tool", { operator: "operator:other" })
    expect(other.origin).toMatchObject({ kind: "star", layer: "defaults" })
    // The written `"*"` of the layer has a name of its own (`<layer>:*`); the agent's rule is not it.
    expect(other.rule).toBe("defaults:*")
    expect(other.ruleIds).toEqual(["defaults:*"])
  })
  it("a session that only carries the agent's label is unidentified and gets no agent rule", () => {
    const unnamed = origin("app:own/tool", {})
    expect(unnamed).toMatchObject({ identified: false, origin: { kind: "unidentified" }, delegable: false })
    expect(unnamed.origins.every(o => o.kind !== "agent-layer")).toBe(true)
  })
  it("a sub-agent using its launcher's layer is not told it has its own", () => {
    const sub = origin("app:own/tool", { operator: "operator:nobody" }, [drafter])
    expect(sub.origins.some(o => o.kind === "launcher-layer")).toBe(true)
    expect(sub.origins.every(o => o.kind !== "agent-layer")).toBe(true)
  })
  it("lists the origin of every subject when all allow", () => {
    const res = run(rules, { target: "app:own/tool", subjects: [{ target: "app:d/tool" }] })
    expect(res.origins).toEqual([{ kind: "agent-layer", layer: "drafter", copy: "sealed" }, { kind: "defaults", copy: "sealed" }])
  })
  it("a refusal and today's path say so", () => {
    expect(run(rules, { target: "zzz:a/b" }).origin).toEqual({ kind: "refusal", copy: "none" })
    expect(run(none, { target: "app:a/b" }).origin).toEqual({ kind: "none", copy: "none" })
  })
})

describe("notify", () => {
  const rule = (verdict: string) => ({ defaults: { rules: { [SEND]: verdict } } })

  it("is read as a verdict, of a rule and of a star", () => {
    expect(state({ defaults: { "*": "notify", rules: { [SEND]: { decision: "notify" } } } }).state).toBe("ok")
    expect(run(sealedOnly({ defaults: { "*": "notify" } }), { target: SEND })).toMatchObject({ verdict: "notify", responders: [], rule: "defaults:*" })
  })

  it("loses to a deny and an ask over every layer, and wins over an allow", () => {
    const unnamed = (a: string, b: string) => run(sealedOnly({ agents: { a: { rules: { [SEND]: a } }, b: { rules: { [SEND]: b } } } }), { target: SEND }, {}).verdict
    expect([unnamed("notify", "deny"), unnamed("notify", "ask"), unnamed("notify", "allow")]).toEqual(["deny", "ask", "ask"])
    expect(run(sealedOnly(rule("notify")), { target: SEND }, {}).verdict).toBe("notify")
  })

  it("is never given by a tool's declared default", () => {
    for (const declaredDefault of ["auto", "always", "on-mutate"] as const) {
      expect(run(none, { target: SEND, declaredDefault }).verdict).toBeUndefined()
      expect(run(sealedOnly({ defaults: {} }), { target: SEND, declaredDefault }).verdict).not.toBe("notify")
    }
  })
})
