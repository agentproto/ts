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
    const { toolDenyRefusal, resetGrantExpanders } = await import("../tools/tool-deny-refusal.js")
    const grants = [deny("agentproto/acme.items.list")]
    try {
      resetGrantExpanders()
      expect(toolDenyRefusal(grants as never, "acme_items_list", "s1")).toBeUndefined()
      withSessionRestrictions(async () => undefined, { get: () => undefined }, { apps, warn: () => undefined })
      expect(toolDenyRefusal(grants as never, "acme_items_list", "s1")).toBeDefined()
      expect(toolDenyRefusal(grants as never, "acme_report", "s1")).toBeUndefined()
    } finally {
      resetGrantExpanders()
    }
  })
  it("two gateways in one process: each refusal is widened with the apps of the gateway that owns the session", async () => {
    const { toolDenyRefusal, resetGrantExpanders } = await import("../tools/tool-deny-refusal.js")
    const mine = [app("aaa", tool("items.list"))]
    const theirs = [app("bbb", tool("items.list"))]
    const sessionsA = { get: (id: string) => (id === "sa" ? ({} as never) : undefined) }
    const sessionsB = { get: (id: string) => (id === "sb" ? ({} as never) : undefined) }
    const grants = [deny("agentproto/items.list")]
    try {
      resetGrantExpanders()
      withSessionRestrictions(async () => undefined, sessionsA, { apps: () => mine, warn: () => undefined })
      withSessionRestrictions(async () => undefined, sessionsB, { apps: () => theirs, warn: () => undefined })
      expect(toolDenyRefusal(grants as never, "aaa_items_list", "sa")).toBeDefined()
      expect(toolDenyRefusal(grants as never, "bbb_items_list", "sa")).toBeUndefined()
      expect(toolDenyRefusal(grants as never, "bbb_items_list", "sb")).toBeDefined()
      expect(toolDenyRefusal(grants as never, "aaa_items_list", "sb")).toBeUndefined()
    } finally {
      resetGrantExpanders()
    }
  })
  it("a session no gateway owns is refused with the apps of every gateway", async () => {
    const { toolDenyRefusal, resetGrantExpanders } = await import("../tools/tool-deny-refusal.js")
    const none = { get: () => undefined }
    const grants = [deny("agentproto/items.list")]
    try {
      resetGrantExpanders()
      withSessionRestrictions(async () => undefined, none, { apps: () => [app("aaa", tool("items.list"))], warn: () => undefined })
      withSessionRestrictions(async () => undefined, { get: () => undefined }, { apps: () => [app("bbb", tool("items.list"))], warn: () => undefined })
      expect(toolDenyRefusal(grants as never, "aaa_items_list", "gone")).toBeDefined()
      expect(toolDenyRefusal(grants as never, "bbb_items_list", "gone")).toBeDefined()
      expect(toolDenyRefusal(grants as never, "ccc_items_list", "gone")).toBeUndefined()
    } finally {
      resetGrantExpanders()
    }
  })
  it("an expander added last that gives the grants back and removes itself does not keep the others from widening the first call", async () => {
    const { toolDenyRefusal, resetGrantExpanders, addGrantExpander } = await import("../tools/tool-deny-refusal.js")
    const grants = [deny("agentproto/items.list")]
    try {
      resetGrantExpanders()
      withSessionRestrictions(async () => undefined, { get: () => undefined }, { apps: () => [app("aaa", tool("items.list"))], warn: () => undefined })
      const remove = addGrantExpander({ owns: () => false, expand: g => { remove(); return g } })
      expect(toolDenyRefusal(grants as never, "aaa_items_list", "gone")).toBeDefined()
    } finally {
      resetGrantExpanders()
    }
  })
  it("a `*` deny on a prefix refuses every exposed tool it covers and warns only when it covers none", () => {
    const warn = vi.fn()
    const out = expandDottedGrants([deny("agentproto/acme.items.*")], apps, warn)
    const scopes = JSON.stringify(out)
    expect(scopes).toContain("agentproto/acme_items_list")
    expect(scopes).toContain("agentproto/acme_items_write")
    expect(warn).not.toHaveBeenCalled()
    expandDottedGrants([deny("agentproto/nothing.here.*")], apps, warn)
    expect(warn).toHaveBeenCalledTimes(1)
    // A name with no `*` that fits several tools still warns, and still refuses them all.
    const two = [app("aaa", tool("items.list")), app("bbb", tool("items.list"))]
    const warnTwo = vi.fn()
    const outTwo = JSON.stringify(expandDottedGrants([deny("agentproto/items.list")], () => two, warnTwo))
    expect(warnTwo).toHaveBeenCalledTimes(1)
    expect(outTwo).toContain("agentproto/aaa_items_list")
    expect(outTwo).toContain("agentproto/bbb_items_list")
  })
})

describe("the warning memory", () => {
  it("is bounded: past the cap it restarts, so a line may print again", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const entries = new Set(Array.from({ length: 5001 }, (_, i) => `cap${i}.nothing`))
      resolveDottedNames(entries, apps, "allow")
      const first = spy.mock.calls.filter(c => String(c[0]).includes('"cap0.nothing"')).length
      resolveDottedNames(new Set(["cap0.nothing"]), apps, "allow")
      expect(first).toBe(1)
      expect(spy.mock.calls.filter(c => String(c[0]).includes('"cap0.nothing"')).length).toBe(2)
    } finally {
      spy.mockRestore()
    }
  })
})

describe("the opt-in warning reads what the lists read", () => {
  const optIn = ["acme.items.write"]
  const mention = (warn: ReturnType<typeof vi.fn>): boolean => warn.mock.calls.some(c => String(c[0]).includes("acme_items_write"))
  it("the credential's session, as well as the caller", async () => {
    const warn = vi.fn()
    const wrapped = withSessionRestrictions(async () => undefined, { get: id => (id === "cred" ? { exposedToolOptIn: optIn } : undefined) }, { apps, warn })
    await wrapped(undefined, undefined, undefined, undefined, undefined, undefined, "cred")
    expect(mention(warn)).toBe(true)
  })
  it("a caller still starting, from what its spawn staged", async () => {
    const { stageSpawningCaller } = await import("../spawn/caller-context.js")
    const unstage = stageSpawningCaller("starting", { exposedToolOptIn: optIn })
    try {
      const warn = vi.fn()
      const wrapped = withSessionRestrictions(async () => undefined, { get: () => undefined }, { apps, warn })
      await wrapped(undefined, "starting")
      expect(mention(warn)).toBe(true)
    } finally {
      unstage()
    }
  })
})

describe("a step outside a launcher's lists", () => {
  const launchers = [{ sessionId: "sl", proved: true }]
  const sessions = { get: (id: string) => (id === "sl" ? ({ id, toolRestrictions: { allowTools: ["acme.items.list"] } } as never) : undefined) }
  it("resolves a name written with dots like the mount does", async () => {
    const { listsRefusal } = await import("../tools/launcher-gate.js")
    expect(listsRefusal({ tool: "items.list", names: ["acme_items_list"], launchers, sessions, apps })).toBeUndefined()
    expect(listsRefusal({ tool: "acme.report", names: ["acme_report"], launchers, sessions, apps })).toMatch(/outside the tool lists/)
  })
  it("a deny written with dots still refuses a step of a declared workflow, the launcher here or gone", async () => {
    const { listsRefusal } = await import("../tools/launcher-gate.js")
    const denying = { get: (id: string) => (id === "sl" ? ({ id, toolRestrictions: { denyTools: ["acme.items.list"] } } as never) : undefined) }
    expect(listsRefusal({ tool: "items.list", names: ["acme_items_list"], launchers, sessions: denying, apps, declared: true })).toMatch(/deny list recorded/)
    const gone = [{ sessionId: "s_gone", proved: true, denyTools: ["acme.items.list"] }]
    expect(listsRefusal({ tool: "items.list", names: ["acme_items_list"], launchers: gone, sessions: denying, apps, declared: true })).toMatch(/deny list the session carried/)
    expect(listsRefusal({ tool: "acme.report", names: ["acme_report"], launchers: gone, sessions: denying, apps, declared: true })).toBeUndefined()
  })
})
