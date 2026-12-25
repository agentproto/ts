/**
 * `dotted-names.ts`: how a name written with dots is matched to an exposed tool, on made-up apps (no gateway).
 */
import { describe, expect, it, vi } from "vitest"
import type { AppExposedTool } from "@agentproto/app"
import { expandDottedGrants, matchDotted, resolveDottedNames, resolveDottedRecord, warnDottedOptIn, type ExposingApp } from "../tools/session-restrictions/dotted-names.js"
import { toolListsAdmit } from "../tools/tool-subset.js"
import { withSessionRestrictions } from "../tools/session-restrictions/gateway.js"
import { resolveAppUiCaller } from "../http/routes/app-operator.js"
import { gatewayToolRefusal } from "../tools/tool-deny-gate.js"
import type { IncomingMessage } from "node:http"

const tool = (id: string, access: AppExposedTool["access"] = "read"): AppExposedTool => ({ id, access, description: id })
const app = (prefix: string, ...tools: AppExposedTool[]): ExposingApp => ({ exposes: { prefix, tools } })
const APPS: ExposingApp[] = [app("acme", tool("items.list"), tool("items.write", "write"), tool("acme.report", "read")), app("zeta", tool("zeta.stats"))]
const apps = () => APPS

describe("matchDotted", () => {
  it("finds an entry by its id, with or without the app prefix", () => {
    expect(matchDotted("acme.items.list", APPS)).toEqual(["acme_items_list"])
    expect(matchDotted("items.list", APPS)).toEqual(["acme_items_list"])
    expect(matchDotted("acme.report", APPS)).toEqual(["acme_report"])
    expect(matchDotted("zeta.stats", APPS)).toEqual(["zeta_stats"])
  })
  it("finds nothing for a name that is no entry", () => {
    expect(matchDotted("acme.items.nothing", APPS)).toEqual([])
    expect(matchDotted("other.items.list", APPS)).toEqual([])
  })
  it("a name that fits two apps' tools matches both", () => {
    const two = [app("aaa", tool("items.list")), app("bbb", tool("items.list"))]
    expect(matchDotted("items.list", two)).toEqual(["aaa_items_list", "bbb_items_list"])
  })
  it("a `*` entry covers the exposed names starting with the spelled prefix and nothing else", () => {
    expect(matchDotted("acme.items.*", APPS)).toEqual(["acme_items_list", "acme_items_write"])
    expect(matchDotted("acme.*", APPS)).toEqual(["acme_items_list", "acme_items_write", "acme_report"])
    expect(matchDotted("app.*", APPS)).toEqual([])
  })
})

describe("resolveDottedNames", () => {
  it("leaves a list with no dotted name untouched and never reads the apps", () => {
    const read = vi.fn(apps)
    const names = new Set(["daemon_health", "app_*"])
    expect(resolveDottedNames(names, read, "allow")).toBe(names)
    expect(resolveDottedNames(undefined, read, "allow")).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })
  it("allow: one match admits it; none or several admit nothing, with a warning naming the entry", () => {
    const warn = vi.fn()
    const two = () => [app("aaa", tool("items.list")), app("bbb", tool("items.list"))]
    expect([...resolveDottedNames(new Set(["acme.items.list", "daemon_health"]), apps, "allow", warn)!].sort()).toEqual(["acme.items.list", "acme_items_list", "daemon_health"])
    // None or several: nothing but the entry as written, which names only itself.
    expect([...resolveDottedNames(new Set(["no.such"]), apps, "allow", warn)!]).toEqual(["no.such"])
    expect([...resolveDottedNames(new Set(["items.list"]), two, "allow", warn)!]).toEqual(["items.list"])
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn.mock.calls[0]![0]).toContain('"no.such"')
    expect(warn.mock.calls[1]![0]).toContain("aaa_items_list, bbb_items_list")
  })
  it("an allowlist whose names all fail to resolve admits no exposed tool and no daemon tool, only a tool of the exact name written", () => {
    const resolved = resolveDottedNames(new Set(["no.such"]), apps, "allow", () => undefined)!
    expect(toolListsAdmit("acme_items_list", { allowTools: resolved })).toBe(false)
    expect(toolListsAdmit("daemon_health", { allowTools: resolved })).toBe(false)
    expect(toolListsAdmit("no.such", { allowTools: resolved })).toBe(true)
  })
  it("`skill.<name>` entries are left alone: no resolution, no warning", () => {
    const warn = vi.fn()
    const names = new Set(["skill.review", "daemon_health"])
    expect(resolveDottedNames(names, apps, "allow", warn)).toBe(names)
    expect([...resolveDottedNames(new Set(["skill.review", "acme.report"]), apps, "deny", warn)!].sort()).toEqual(["acme.report", "acme_report", "skill.review"])
    warnDottedOptIn(["skill.review"], apps, warn)
    expect(warn).not.toHaveBeenCalled()
    expect(expandDottedGrants([{ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope: "agentproto/skill.review" }] } as never], apps, warn).length).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })
  it("deny: every match is refused, and a warning says when there is not exactly one", () => {
    const warn = vi.fn()
    const two = () => [app("aaa", tool("items.list")), app("bbb", tool("items.list"))]
    expect([...resolveDottedNames(new Set(["items.list"]), two, "deny", warn)!].sort()).toEqual(["aaa_items_list", "bbb_items_list", "items.list"])
    // The entry as written stays: a refusal that already worked keeps working.
    expect([...resolveDottedNames(new Set(["no.such"]), apps, "deny", warn)!]).toEqual(["no.such"])
    expect(warn).toHaveBeenCalledTimes(2)
  })
  it("a refusal wins over an allowlist that names the tool the other way", () => {
    const allow = resolveDottedNames(new Set(["acme_items_list", "acme.report"]), apps, "allow")!
    const deny = resolveDottedNames(new Set(["acme.items.list"]), apps, "deny")!
    expect(toolListsAdmit("acme_items_list", { allowTools: allow, denyTools: deny })).toBe(false)
    expect(toolListsAdmit("acme_report", { allowTools: allow, denyTools: deny })).toBe(true)
  })
})

describe("resolveDottedRecord", () => {
  it("resolves a recorded list on its own, keeps an empty one empty, and returns the same record when nothing is dotted", () => {
    const plain = { allowTools: ["daemon_health"] }
    expect(resolveDottedRecord(plain, apps)).toBe(plain)
    expect(resolveDottedRecord({ allowTools: [] }, apps)).toEqual({ allowTools: [] })
    expect(resolveDottedRecord({ allowTools: ["acme.items.list"], denyTools: ["acme.report"] }, apps)).toEqual({ allowTools: ["acme.items.list", "acme_items_list"], denyTools: ["acme.report", "acme_report"] })
    expect(resolveDottedRecord({ allowTools: ["no.such"] }, apps, () => undefined)).toEqual({ allowTools: ["no.such"] })
  })
})

describe("warnDottedOptIn", () => {
  it("a dotted opt-in does not open a write tool: the warning gives the exact name to list", () => {
    const warn = vi.fn()
    warnDottedOptIn(["acme.items.write"], apps, warn)
    expect(warn.mock.calls[0]![0]).toContain("acme_items_write")
    warnDottedOptIn(["no.such"], apps, warn)
    expect(warn).toHaveBeenCalledTimes(2)
    warnDottedOptIn(["acme_items_write", "daemon_health"], apps, warn)
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe("withSessionRestrictions", () => {
  const seen = async (url: { allow?: string[]; deny?: string[] }, record?: { allowTools?: string[]; denyTools?: string[] }) => {
    const calls: unknown[][] = []
    const wrapped = withSessionRestrictions(
      async (...args) => { calls.push(args) },
      { get: id => (id === "s1" && record ? { toolRestrictions: record } : undefined) },
      { apps, warn: () => undefined },
    )
    await wrapped(url.deny ? new Set(url.deny) : undefined, "s1", undefined, undefined, url.allow ? new Set(url.allow) : undefined)
    return { deny: calls[0]![0] as Set<string> | undefined, allow: calls[0]![4] as Set<string> | undefined }
  }
  it("resolves the URL's lists and each recorded list before composing them", async () => {
    const out = await seen({ allow: ["acme_items_list", "acme.report"] }, { allowTools: ["acme.items.list", "zeta.stats"] })
    expect([...out.allow!]).toEqual(["acme_items_list"])
    expect(toolListsAdmit("acme_report", { allowTools: out.allow })).toBe(false)
  })
  it("a dotted allowlist that resolves to nothing reaches the factory as a list, never as no list, and admits no exposed tool", async () => {
    const out = await seen({ allow: ["no.such"] })
    expect(out.allow).toBeDefined()
    expect(toolListsAdmit("acme_items_list", { allowTools: out.allow })).toBe(false)
    expect(toolListsAdmit("daemon_health", { allowTools: out.allow })).toBe(false)
  })
  it("denials are the union, whatever the spelling", async () => {
    const out = await seen({ deny: ["acme.items.list"] }, { denyTools: ["acme_report"] })
    expect([...out.deny!].sort()).toEqual(["acme.items.list", "acme_items_list", "acme_report"])
  })
})

describe("the app route's lists", () => {
  const req = (url: string) => ({ url, headers: {} }) as unknown as IncomingMessage
  const parse = (url: string, key: "allowTools" | "denyTools") => {
    const raw = new URL(url, "http://x").searchParams.get(key)
    return raw === null ? undefined : new Set(raw.split(",").filter(Boolean))
  }
  const lists = (url: string, record?: { allowTools?: string[]; denyTools?: string[] }) =>
    resolveAppUiCaller(req(url), "crm", true, () => true, false, () => "s1", parse, id => (id === "s1" ? record : undefined), undefined, apps).toolLists

  it("a refusal written with dots, in the URL or on the session record, refuses the matching tool", () => {
    expect(gatewayToolRefusal("acme_items_list", lists("/apps/crm/tool-call?denyTools=acme.items.list"))).toContain("denyTools/allowTools")
    expect(gatewayToolRefusal("acme_items_list", lists("/apps/crm/tool-call", { denyTools: ["acme.items.list"] }))).toContain("denyTools/allowTools")
    expect(gatewayToolRefusal("acme_report", lists("/apps/crm/tool-call", { denyTools: ["acme.items.list"] }))).toBeUndefined()
  })
  it("a dotted allow admits the one tool, an unknown one admits nothing", () => {
    expect(gatewayToolRefusal("acme_items_list", lists("/apps/crm/tool-call?allowTools=acme.items.list"))).toBeUndefined()
    expect(gatewayToolRefusal("acme_report", lists("/apps/crm/tool-call?allowTools=acme.items.list"))).toContain("denyTools/allowTools")
    expect(gatewayToolRefusal("acme_items_list", lists("/apps/crm/tool-call?allowTools=no.such"))).toContain("denyTools/allowTools")
  })
})

describe("expandDottedGrants", () => {
  const deny = (scope: string) => ({ principal: "*", effect: "deny", actions: [{ action: "tool:invoke", scope }] }) as never
  it("adds the same deny on the exposed tools a dotted scope stands for, and keeps the grant as written", () => {
    const grants = [deny("agentproto/acme.items.list"), deny("github/issue.read")]
    const out = expandDottedGrants(grants, apps, () => undefined)
    expect(out.length).toBe(3)
    expect(JSON.stringify(out[2])).toContain("agentproto/acme_items_list")
    // An imported server's own dotted names are not touched.
    expect(JSON.stringify(out)).not.toContain("github/acme")
  })
  it("returns the same array when nothing is dotted, and warns when a scope fits none or several", () => {
    const plain = [deny("agentproto/acme_items_list")]
    expect(expandDottedGrants(plain, apps)).toBe(plain)
    const warn = vi.fn()
    expandDottedGrants([deny("agentproto/no.such")], apps, warn)
    expect(warn).toHaveBeenCalledTimes(1)
  })
  it("`toolDenyRefusal` reads the expanded grants once the gateway has installed the expander", async () => {
    const { toolDenyRefusal, setGrantExpander } = await import("../tools/tool-deny-refusal.js")
    const grants = [deny("agentproto/acme.items.list")]
    try {
      setGrantExpander(undefined)
      expect(toolDenyRefusal(grants as never, "acme_items_list", "s1")).toBeUndefined()
      withSessionRestrictions(async () => undefined, { get: () => undefined }, { apps, warn: () => undefined })
      expect(toolDenyRefusal(grants as never, "acme_items_list", "s1")).toBeDefined()
      expect(toolDenyRefusal(grants as never, "acme_report", "s1")).toBeUndefined()
    } finally {
      setGrantExpander(undefined)
    }
  })
})
