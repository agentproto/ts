/**
 * Which AIP-38 grants count as a delegation to decide approvals: the matching
 * of `approval:decide` grants against the caller's launch operator and the
 * request's target. A grant must name `operator://<operator>`, expire and
 * bound its scope; the default `session-label://` principal never counts.
 */

import { describe, expect, it } from "vitest"
import type { Grant } from "@agentproto/policy"

import { delegateCallerOfSession } from "../approvals/delegate-tool.js"
import { evaluateDelegation, isBoundedScope, operatorPrincipal } from "../approvals/delegation.js"
import { configDelegationResolver } from "../approvals/delegation-config.js"
import { validateConfigKeyType, validateConfigKeyValue } from "../config/config-schema.js"
import { configSet } from "../config/config-tools.js"

const OPERATOR = "operator:accountant"
const TARGET = "app:crm/send"
const GRANTED_AT = "2026-12-14T08:00:00.000Z"
const NOW = Date.parse("2026-12-14T09:00:00.000Z")

const grant = (over: Partial<Grant> = {}, scope: string | undefined = "app:crm/*"): Grant =>
  ({
    principal: "operator://accountant",
    actions: [{ action: "approval:decide", ...(scope !== undefined ? { scope } : {}) }],
    ttl_seconds: 3600 * 8,
    granted_at: GRANTED_AT,
    ...over,
  }) as Grant

const decide = (grants: Grant[], operator = OPERATOR, target = TARGET) => evaluateDelegation(grants, operator, target, NOW)

describe("the principal is the launch operator", () => {
  it("maps an operator ref to operator://", () => {
    expect(operatorPrincipal("operator:accountant")).toBe("operator://accountant")
    expect(operatorPrincipal("ws://operators/accountant")).toBe("operator://accountant")
    expect(operatorPrincipal("operator:crm@acme/main")).toBe("operator://crm@acme/main")
    expect(operatorPrincipal("not a ref")).toBeUndefined()
  })
})

describe("grant matching", () => {
  it("a grant on the right target admits, exact or by prefix", () => {
    expect(decide([grant({}, "app:crm/send")])).toMatchObject({ id: "grants[0]", until: expect.any(Number) })
    expect(decide([grant()])).toMatchObject({ id: "grants[0]", until: expect.any(Number) })
  })

  it("another target is not delegated", () => {
    expect(decide([grant()], OPERATOR, "app:books/post")).toBeUndefined()
    expect(decide([grant({}, "app:crm/send")], OPERATOR, "app:crm/delete")).toBeUndefined()
  })

  it("an expired grant is not delegated", () => {
    const old = grant({ granted_at: "2026-12-13T00:00:00.000Z", ttl_seconds: 3600 })
    expect(decide([old])).toBeUndefined()
  })

  it("another operator is not delegated, a lookalike included", () => {
    expect(decide([grant()], "operator:someone-else")).toBeUndefined()
    expect(decide([grant()], "operator:accountant@acme/main")).toBeUndefined()
  })

  it("a session-label principal never counts for this action", () => {
    // The default principal AIP-38 derives for a session; a label can be set by a tool.
    expect(decide([grant({ principal: "session-label://accountant" })])).toBeUndefined()
  })

  it("a wildcard or class principal is not a delegation", () => {
    for (const principal of ["*", "operator://*", "operator://acc*", "group://accountants", "role://approver", "org://acme", "bot://accountant"]) {
      expect(decide([grant({ principal })]), principal).toBeUndefined()
    }
    expect(decide([grant({ principal: { ref: "operator://accountant" } })])).toBeUndefined()
  })

  it("a grant for another action does not admit", () => {
    const other = grant({ actions: [{ action: "session:message", scope: "app:crm/*" }] })
    expect(decide([other])).toBeUndefined()
    const wide = grant({ actions: [{ action: "approval:*", scope: "app:crm/*" }] })
    expect(decide([wide])).toBeUndefined()
  })

  it("an explicit deny wins over an allow, and a revoked grant admits nothing", () => {
    expect(decide([grant(), grant({ effect: "deny" })])).toBeUndefined()
    expect(decide([grant({ revoked: true })])).toBeUndefined()
  })

  it("the id names the grant that decided", () => {
    expect(decide([grant({ principal: "operator://other" }), grant()])).toMatchObject({ id: "grants[1]", until: expect.any(Number) })
  })
})

describe("a delegation must expire and be bounded", () => {
  it("a grant with no expiration is not_delegated", () => {
    const { ttl_seconds: _ttl, ...noTtl } = grant()
    expect(decide([noTtl as Grant])).toBeUndefined()
  })

  it("a lone * scope is refused", () => {
    expect(decide([grant({}, "*")])).toBeUndefined()
  })

  it("an absent scope is refused", () => {
    expect(decide([grant({ actions: [{ action: "approval:decide" }] })])).toBeUndefined()
  })

  it("an empty prefix such as app:* is refused", () => {
    expect(decide([grant({}, "app:*")])).toBeUndefined()
    expect(decide([grant({}, "action:*")])).toBeUndefined()
  })

  it("isBoundedScope", () => {
    expect(isBoundedScope("app:crm/*")).toBe(true)
    expect(isBoundedScope("app:crm/send")).toBe(true)
    expect(isBoundedScope("crm/*")).toBe(true)
    expect(isBoundedScope("*")).toBe(false)
    expect(isBoundedScope("")).toBe(false)
    expect(isBoundedScope(undefined)).toBe(false)
    expect(isBoundedScope("app:*")).toBe(false)
    expect(isBoundedScope("app:crm/*/x*")).toBe(false)
  })

  it("a malformed grant list delegates nobody instead of throwing", () => {
    expect(decide([{ principal: "operator://accountant" } as unknown as Grant])).toBeUndefined()
  })
})

describe("where the grants are read", () => {
  it("the daemon resolver reads approvals.grants fresh on every call", async () => {
    let grants: Grant[] = [grant({ granted_at: new Date().toISOString() })]
    const resolve = configDelegationResolver(async () => ({ approvals: { grants } }) as never)
    expect(await resolve(OPERATOR, TARGET)).toMatchObject({ id: "grants[0]", until: expect.any(Number) })
    grants = [grant({ granted_at: new Date().toISOString(), revoked: true })]
    expect(await resolve(OPERATOR, TARGET)).toBeUndefined()
    const none = configDelegationResolver(async () => ({}) as never)
    expect(await none(OPERATOR, TARGET)).toBeUndefined()
  })

  it("approvals.grants accepts only approval:decide grants, and the evaluator sees nothing under defaults.messaging.grants", async () => {
    expect(validateConfigKeyValue("approvals.grants", [grant()]).ok).toBe(false) // not writable: the CLI path validates type only
    expect(validateConfigKeyType("approvals.grants", [grant()]).ok).toBe(true)
    expect(validateConfigKeyType("approvals.grants", [{ ...grant(), actions: [{ action: "session:message" }] }]).ok).toBe(false)
    const elsewhere = configDelegationResolver(async () => ({ defaults: { messaging: { grants: [grant()] } } }) as never)
    expect(await elsewhere(OPERATOR, TARGET)).toBeUndefined()
  })
})

describe("only an identity the daemon attests holds the delegation", () => {
  const spawned = { kind: "agent", operator: OPERATOR, operatorProved: true, model: "m" }

  it("a session the daemon spawned carries its launch operator", () => {
    expect(delegateCallerOfSession("sess_1", spawned)).toEqual({ operator: OPERATOR, modelId: "m" })
  })

  it("an operator named without proof (or by a row that predates the proof) holds no delegation", () => {
    expect(delegateCallerOfSession("sess_1", { ...spawned, operatorProved: false })).toEqual({ modelId: "m" })
    expect(delegateCallerOfSession("sess_1", { kind: "agent", operator: OPERATOR, model: "m" })).toEqual({ modelId: "m" })
    expect(delegateCallerOfSession("sess_1", { ...spawned, operatorProved: "yes" })).toEqual({ modelId: "m" })
  })

  it("the shared claude-desktop identity carries none, whatever its row says", () => {
    expect(delegateCallerOfSession("claude-desktop", spawned)?.operator).toBeUndefined()
  })

  it("an external row (a declared cc: address, or one a bridge attests) carries none", () => {
    expect(delegateCallerOfSession("cc:abc", { kind: "external", operator: OPERATOR })?.operator).toBeUndefined()
    expect(delegateCallerOfSession("cc:abc", { kind: "external" })?.operator).toBeUndefined()
  })

  it("a host-spawned session with no operator, or an unknown session, carries none", () => {
    expect(delegateCallerOfSession("sess_2", { kind: "agent" })?.operator).toBeUndefined()
    expect(delegateCallerOfSession("sess_ghost", undefined)).toBeUndefined()
  })
})

describe("the key is the operator's, not a model's", () => {
  const deps = { bootConfig: {}, loadCfg: async () => ({}) as never, saveCfg: async () => undefined, configPath: () => "/tmp/agentproto-test-config.json" }

  it("config_set refuses the key for the operator: not writable", async () => {
    expect(await configSet({ key: "approvals.grants", value: [grant()] }, deps as never)).toMatchObject({ ok: false, error: "not_writable" })
  })

  it("config_set refuses it for a session caller too, as operator-only, before anything else", async () => {
    const session = { credentialSessionId: "sess_agent", isHostSpawned: () => true }
    expect(await configSet({ key: "approvals.grants", value: [grant()] }, deps as never, session)).toMatchObject({ ok: false, error: "operator_only" })
    expect(await configSet({ key: "approvals.grants", unset: true }, deps as never, session)).toMatchObject({ ok: false, error: "operator_only" })
  })
})
