import { describe, expect, it } from "vitest"

import { DAEMON_TOOL_NAMES } from "../../../tools/daemon-tool-names.generated.js"
import { MAX_ENVELOPE_DEPTH, cardAllowsOpenWrite, cardSaysRead, decideOwnerCrossAppTool, decideOwnerTool, remoteOpenProblem, type OwnerAppFacts, type OwnerToolCard } from "../decide.js"
import { OPEN_HOST_READS } from "../closed-set.js"

const APP = "@acme/notes"
const readCard: OwnerToolCard = { riskLevel: 0, costClass: "trivial", approval: "auto", mutates: [], tags: [] }
const writeCard: OwnerToolCard = { riskLevel: 1, costClass: "trivial", approval: "auto", mutates: ["notes"], tags: [] }

function facts(over: Partial<{ uiTools: string[]; pageTools: string[]; exposes: Array<[string, "read" | "write" | "approve"]>; cards: Array<[string, OwnerToolCard]>; cardsReadable: boolean; open: string[]; close: string[] }> = {}): OwnerAppFacts {
  return {
    appId: APP,
    uiTools: over.uiTools ?? [],
    pageTools: over.pageTools ?? [],
    exposes: new Map(over.exposes ?? []),
    cards: new Map(over.cards ?? []),
    cardsReadable: over.cardsReadable ?? true,
    remoteOpen: over.open ?? [],
    remoteClose: over.close ?? [],
  }
}

const reasonOf = (d: ReturnType<typeof decideOwnerTool>): string => (d.open ? "open" : d.reason)

describe("the card says read", () => {
  it.each<[string, Partial<OwnerToolCard>, boolean]>([
    ["risk 0, trivial, auto", {}, true],
    ["risk 1", { riskLevel: 1 }, false],
    ["metered", { costClass: "metered" }, false],
    ["expensive", { costClass: "expensive" }, false],
    ["approval always", { approval: "always" }, false],
    ["a policy approval", { approval: "policy:x" }, false],
    ["on-mutate and nothing mutated", { approval: "on-mutate" }, true],
    ["on-mutate and something mutated", { approval: "on-mutate", mutates: ["a"] }, false],
    ["auto but mutates", { mutates: ["a"] }, false],
    ["a mutator tag", { tags: ["mutator"] }, false],
    ["a write tag", { tags: ["write"] }, false],
  ])("%s", (_l, over, expected) => {
    expect(cardSaysRead({ ...readCard, ...over })).toBe(expected)
  })
})

describe("what ui.remote.open may open", () => {
  it.each<[string, Partial<OwnerToolCard>, boolean]>([
    ["a small write", {}, true],
    ["a risk of 2", { riskLevel: 2 }, false],
    ["a risk of 1", { riskLevel: 1 }, true],
    ["a metered cost", { costClass: "metered" }, false],
    ["an approval", { approval: "always" }, false],
    ["on-mutate, which asks for what it mutates", { approval: "on-mutate" }, false],
  ])("%s", (_l, over, expected) => {
    expect(cardAllowsOpenWrite({ ...writeCard, ...over })).toBe(expected)
  })

  it("is refused for a closed tool, a tool outside ui.tools, an imported tool, a tool with no card, and an approve exposure", () => {
    const f = facts({ uiTools: ["config_set", "imported:x/y", "nocard", "pin", "approver"], cards: [["pin", writeCard], ["approver", writeCard]], exposes: [["approver", "approve"]] })
    expect(remoteOpenProblem(f, "config_set")).toMatch(/closed set/)
    expect(remoteOpenProblem(f, "elsewhere")).toMatch(/ui\.tools/)
    expect(remoteOpenProblem(f, "imported:x/y")).toMatch(/imported/)
    expect(remoteOpenProblem(f, "nocard")).toMatch(/TOOL\.md/)
    expect(remoteOpenProblem(f, "approver")).toMatch(/approval/)
    expect(remoteOpenProblem(f, "pin")).toBeUndefined()
  })
})

describe("decideOwnerTool: one row per rule", () => {
  it("opens a tool of the app that exposes a read and whose card agrees", () => {
    const f = facts({ uiTools: ["note_list"], exposes: [["note_list", "read"]], cards: [["note_list", readCard]] })
    expect(decideOwnerTool(f, "note_list", { q: 1 })).toEqual({ open: true, runner: "app", tool: "note_list", args: { q: 1 } })
  })

  it("opens a tool whose card alone says read", () => {
    const f = facts({ uiTools: ["note_list"], cards: [["note_list", readCard]] })
    expect(reasonOf(decideOwnerTool(f, "note_list", {}))).toBe("open")
  })

  it("closes a tool that is not in this app's ui.tools, a tool of exposes only, and the free page tools", () => {
    const f = facts({ uiTools: ["note_list"], exposes: [["other", "read"]], cards: [["other", readCard]] })
    expect(reasonOf(decideOwnerTool(f, "other", {}))).toBe("not_in_ui_tools")
    expect(reasonOf(decideOwnerTool(f, "adapter_list", {}))).toBe("not_in_ui_tools")
    expect(reasonOf(decideOwnerTool(f, "", {}))).toBe("not_in_ui_tools")
  })

  it("closes an app tool with no card, an imported tool, a page-only tool, and everything when the cards cannot be read", () => {
    const f = facts({ uiTools: ["nocard", "imported:x/y", "pageonly", "note_list"], exposes: [["nocard", "read"]], pageTools: ["pageonly"], cards: [["pageonly", readCard]] })
    expect(reasonOf(decideOwnerTool(f, "nocard", {}))).toBe("no_card")
    expect(reasonOf(decideOwnerTool(f, "imported:x/y", {}))).toBe("imported")
    expect(reasonOf(decideOwnerTool(f, "pageonly", {}))).toBe("page_only")
    const broken = facts({ uiTools: ["app_data_read"], cardsReadable: false })
    expect(reasonOf(decideOwnerTool(broken, "app_data_read", { appId: APP }))).toBe("no_card")
  })

  it("contradiction between exposes and the card: the stricter wins, whichever way", () => {
    const base = { uiTools: ["t"] }
    for (const over of [{ approval: "always" }, { costClass: "metered" }, { riskLevel: 1 }, { mutates: ["x"] }] as Array<Partial<OwnerToolCard>>) {
      const f = facts({ ...base, exposes: [["t", "read"]], cards: [["t", { ...readCard, ...over }]] })
      expect(reasonOf(decideOwnerTool(f, "t", {})), JSON.stringify(over)).toBe("not_a_read")
    }
    const writeExposure = facts({ ...base, exposes: [["t", "write"]], cards: [["t", readCard]] })
    expect(reasonOf(decideOwnerTool(writeExposure, "t", {}))).toBe("not_a_read")
    const approveExposure = facts({ ...base, exposes: [["t", "approve"]], cards: [["t", readCard]] })
    expect(reasonOf(decideOwnerTool(approveExposure, "t", {}))).toBe("not_a_read")
  })

  it("a host tool is open only if it is in the host's open list", () => {
    const f = facts({ uiTools: ["daemon_health", "session_list", "memory_read", "agent_output", "config_set", "file_read", "nothing_like_it"] })
    expect(decideOwnerTool(f, "daemon_health", {})).toEqual({ open: true, runner: "host", tool: "daemon_health", args: {} })
    // no kind, or "all": narrowed to agent sessions; terminal, command and external: refused
    expect(decideOwnerTool(f, "session_list", {})).toMatchObject({ open: true, runner: "host", args: { kind: "agent-cli" } })
    expect(decideOwnerTool(f, "session_list", { kind: "all" })).toMatchObject({ open: true, args: { kind: "agent-cli" } })
    for (const kind of ["terminal", "command", "external"]) expect(reasonOf(decideOwnerTool(f, "session_list", { kind })), kind).toBe("host_read_args")
    expect(reasonOf(decideOwnerTool(f, "session_list", { kind: "command" }))).toBe("host_read_args")
    expect(reasonOf(decideOwnerTool(f, "memory_read", {}))).toBe("host_tool_not_open")
    expect(decideOwnerTool(f, "agent_output", { sessionId: "s" })).toMatchObject({ open: true, runner: "host" }) // whose session it is, is the route's check (own-app.ts)
    expect(decideOwnerTool(f, "session_list", { full: true })).toEqual({ open: true, runner: "host", tool: "session_list", args: { kind: "agent-cli" } })
    expect(reasonOf(decideOwnerTool(f, "session_list", { includeCommands: true }))).toBe("host_read_args")
    expect(reasonOf(decideOwnerTool(f, "config_set", {}))).toBe("closed_set")
    expect(reasonOf(decideOwnerTool(f, "file_read", {}))).toBe("closed_set")
    expect(reasonOf(decideOwnerTool(f, "nothing_like_it", {}))).toBe("no_card")
  })

  it("the closed set wins over exposes, the card and ui.remote.open", () => {
    const f = facts({ uiTools: ["config_set", "tunnel_create"], exposes: [["config_set", "read"]], cards: [["config_set", readCard], ["tunnel_create", writeCard]], open: ["config_set", "tunnel_create"] })
    expect(reasonOf(decideOwnerTool(f, "config_set", {}))).toBe("closed_set")
    expect(reasonOf(decideOwnerTool(f, "tunnel_create", {}))).toBe("closed_set")
  })

  it("table: every built-in host tool is closed unless it is an open read the app lists", () => {
    const all = [...DAEMON_TOOL_NAMES] as string[]
    const f = facts({ uiTools: all })
    const open = all.filter(name => [{}, { appId: APP }, { window: "7d", groupBy: ["model"] }].some(args => decideOwnerTool(f, name, args).open))
    expect(open.sort()).toEqual([...OPEN_HOST_READS].sort())
  })

  it("an app tool bearing the name of a host read is judged as the app's tool, in both directions", () => {
    const risky = facts({ uiTools: ["app_data_read"], cards: [["app_data_read", { ...readCard, riskLevel: 2 }]] })
    expect(reasonOf(decideOwnerTool(risky, "app_data_read", { appId: APP }))).toBe("not_a_read")
    const benign = facts({ uiTools: ["adapter_list"], cards: [["adapter_list", readCard]] })
    expect(decideOwnerTool(benign, "adapter_list", {})).toMatchObject({ open: true, runner: "app" })
    // an app tool bearing a name rule 8 closes stays closed by name: a deliberate, stricter choice than the spec's
    const named = facts({ uiTools: ["auth_profile_list"], cards: [["auth_profile_list", readCard]] })
    expect(reasonOf(decideOwnerTool(named, "auth_profile_list", {}))).toBe("closed_set")
    // a name that is only "not opened yet" is not closed by name: the app's own card decides
    const unclassified = facts({ uiTools: ["memory_read"], cards: [["memory_read", readCard]] })
    expect(decideOwnerTool(unclassified, "memory_read", {})).toMatchObject({ open: true, runner: "app" })
  })

  it("ui.remote.close wins over ui.remote.open and over a read", () => {
    const f = facts({ uiTools: ["note_list", "note_pin"], cards: [["note_list", readCard], ["note_pin", writeCard]], open: ["note_pin"], close: ["note_list", "note_pin"] })
    expect(reasonOf(decideOwnerTool(f, "note_list", {}))).toBe("closed_by_app")
    expect(reasonOf(decideOwnerTool(f, "note_pin", {}))).toBe("closed_by_app")
  })

  it("ui.remote.open opens a small write, and only what the card allows", () => {
    const f = facts({ uiTools: ["note_pin", "note_nuke", "note_pay"], cards: [["note_pin", writeCard], ["note_nuke", { ...writeCard, approval: "always" }], ["note_pay", { ...writeCard, costClass: "metered" }]], open: ["note_pin", "note_nuke", "note_pay"] })
    expect(reasonOf(decideOwnerTool(f, "note_pin", {}))).toBe("open")
    expect(reasonOf(decideOwnerTool(f, "note_nuke", {}))).toBe("not_a_read")
    expect(reasonOf(decideOwnerTool(f, "note_pay", {}))).toBe("not_a_read")
    // without ui.remote.open the same write stays closed
    expect(reasonOf(decideOwnerTool(facts({ uiTools: ["note_pin"], cards: [["note_pin", writeCard]] }), "note_pin", {}))).toBe("not_a_read")
  })
})

describe("decideOwnerTool: the app of the route is forced on the data plane", () => {
  const f = facts({ uiTools: ["app_data_read", "app_state_list", "app_data_list", "app_state_get", "app_data_write"] })
  it("injects it when the call names none, keeps it when it names the same app", () => {
    expect(decideOwnerTool(f, "app_data_read", { path: "a.json" })).toEqual({ open: true, runner: "host", tool: "app_data_read", args: { path: "a.json", appId: APP } })
    expect(decideOwnerTool(f, "app_state_list", { appId: APP })).toMatchObject({ open: true, args: { appId: APP } })
  })
  it("refuses, and does not rewrite, an args value naming another app", () => {
    for (const tool of ["app_data_read", "app_data_list", "app_state_get", "app_state_list"]) {
      expect(reasonOf(decideOwnerTool(f, tool, { appId: "@acme/ledger" })), tool).toBe("other_app_data")
      expect(reasonOf(decideOwnerTool(f, tool, { appId: 7 })), tool).toBe("other_app_data")
    }
  })
  it("never opens a write of the data plane", () => {
    expect(reasonOf(decideOwnerTool(f, "app_data_write", { appId: APP }))).toBe("closed_set")
  })
})

describe("decideOwnerTool: an envelope tool", () => {
  const f = facts({ uiTools: ["note_list", "config_set", "app_data_read"], cards: [["note_list", readCard]] })
  const wrap = (tool: string, args: Record<string, unknown>, appId?: unknown): Record<string, unknown> => ({ tool, args, ...(appId !== undefined ? { appId } : {}) })

  it("judges the inner tool", () => {
    expect(decideOwnerTool(f, "app_tool_call", wrap("note_list", { q: 1 }))).toEqual({ open: true, runner: "app", tool: "note_list", args: { q: 1 } })
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", wrap("config_set", {})))).toBe("closed_set")
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", wrap("not_listed", {})))).toBe("not_in_ui_tools")
  })

  it("forces the route's app on the inner data plane call", () => {
    expect(decideOwnerTool(f, "app_tool_call", wrap("app_data_read", { path: "p" }))).toMatchObject({ open: true, args: { appId: APP, path: "p" } })
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", wrap("app_data_read", { appId: "@acme/ledger" })))).toBe("other_app_data")
  })

  it("closes an inner call that names another app, or is malformed", () => {
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", wrap("note_list", {}, "@acme/ledger")))).toBe("envelope_other_app")
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", wrap("note_list", {}, APP)))).toBe("open")
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", {}))).toBe("envelope_malformed")
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", { tool: "note_list", args: [] }))).toBe("envelope_malformed")
    expect(reasonOf(decideOwnerTool(f, "app_tool_call", { tool: "note_list", appId: 3 }))).toBe("envelope_other_app")
  })

  it("looks through nested envelopes up to a bound, and judges the innermost", () => {
    let call: { tool: string; args: Record<string, unknown> } = { tool: "note_list", args: {} }
    for (let i = 0; i < MAX_ENVELOPE_DEPTH; i++) call = { tool: "app_tool_call", args: call }
    expect(reasonOf(decideOwnerTool(f, call.tool, call.args))).toBe("open")
    const tooDeep = { tool: "app_tool_call", args: call }
    expect(reasonOf(decideOwnerTool(f, tooDeep.tool, tooDeep.args))).toBe("envelope_too_deep")
    let bad: { tool: string; args: Record<string, unknown> } = { tool: "config_set", args: {} }
    for (let i = 0; i < MAX_ENVELOPE_DEPTH; i++) bad = { tool: "app_tool_call", args: bad }
    expect(reasonOf(decideOwnerTool(f, bad.tool, bad.args))).toBe("closed_set")
  })
})

describe("decideOwnerCrossAppTool: another app's tool", () => {
  const target = (over: Parameters<typeof facts>[0] = {}): OwnerAppFacts => ({ ...facts({ exposes: [["ledger_read", "read"]], cards: [["ledger_read", readCard]], ...over }), appId: "@acme/ledger" })

  it("opens a read the target exposes and whose card agrees, with no entry in the target's ui.tools", () => {
    expect(decideOwnerCrossAppTool(target(), "ledger_read", { a: 1 })).toEqual({ open: true, runner: "app", tool: "ledger_read", args: { a: 1 } })
  })

  it("closes a write, an approve exposure, a card that disagrees, a missing card, a closed name, an imported and a page-only tool", () => {
    expect(reasonOf(decideOwnerCrossAppTool(target({ exposes: [["ledger_post", "write"]], cards: [["ledger_post", writeCard]], uiTools: ["ledger_post"], open: ["ledger_post"] }), "ledger_post", {}))).toBe("not_a_read")
    expect(reasonOf(decideOwnerCrossAppTool(target({ exposes: [["t", "approve"]], cards: [["t", readCard]] }), "t", {}))).toBe("not_a_read")
    expect(reasonOf(decideOwnerCrossAppTool(target({ cards: [["ledger_read", { ...readCard, approval: "always" }]] }), "ledger_read", {}))).toBe("not_a_read")
    expect(reasonOf(decideOwnerCrossAppTool(target({ exposes: [["x", "read"]], cards: [] }), "x", {}))).toBe("no_card")
    expect(reasonOf(decideOwnerCrossAppTool(target(), "config_get", {}))).toBe("closed_set")
    expect(reasonOf(decideOwnerCrossAppTool(target(), "imported:a/b", {}))).toBe("imported")
    expect(reasonOf(decideOwnerCrossAppTool(target({ pageTools: ["ledger_read"] }), "ledger_read", {}))).toBe("page_only")
  })

  it("is closed by the target's ui.remote.close, and by unreadable cards", () => {
    expect(reasonOf(decideOwnerCrossAppTool(target({ close: ["ledger_read"] }), "ledger_read", {}))).toBe("closed_by_app")
    expect(reasonOf(decideOwnerCrossAppTool(target({ cardsReadable: false }), "ledger_read", {}))).toBe("no_card")
  })
})

describe("an imported tool the operator agreed to", () => {
  const agreed = (over: Partial<NonNullable<OwnerAppFacts["imported"]>> = {}) => ({ alias: "media", tools: ["list", "read"], aliasBoundTo: APP, ...over })
  const withImported = (over: Parameters<typeof facts>[0] = {}, imported: OwnerAppFacts["imported"] | null = agreed()): OwnerAppFacts => ({
    ...facts({ uiTools: ["imported:media/list", "imported:media/read", "imported:media/list2", "imported:media/write", "imported:other/list"], ...over }),
    ...(imported ? { imported } : {}),
  })

  it("is open for the exact listed id, run as an imported tool, with its arguments untouched", () => {
    expect(decideOwnerTool(withImported(), "imported:media/list", { limit: 2 })).toEqual({ open: true, runner: "imported", tool: "imported:media/list", args: { limit: 2 } })
  })

  it("is closed with no agreement, even when ui.remote.open names it", () => {
    expect(reasonOf(decideOwnerTool(withImported({ open: ["imported:media/list"] }, null), "imported:media/list", {}))).toBe("imported")
  })

  it.each(["imported:media/write", "imported:media/list2", "imported:media/lis", "imported:media/List", "imported:media/list/x", "imported:other/list", "imported:media", "media/list"])("is closed for %s: not the exact id agreed", tool => {
    expect(decideOwnerTool(withImported({ uiTools: [tool] }), tool, {}).open).toBe(false)
  })

  it("is closed when ui.tools does not list it: the agreement only narrows what the app asked for", () => {
    expect(reasonOf(decideOwnerTool(withImported({ uiTools: [] }), "imported:media/list", {}))).toBe("not_in_ui_tools")
  })

  it("is closed when the alias is not bound to this app, or bound to another one", () => {
    expect(reasonOf(decideOwnerTool(withImported({}, agreed({ aliasBoundTo: undefined })), "imported:media/list", {}))).toBe("imported")
    expect(reasonOf(decideOwnerTool(withImported({}, agreed({ aliasBoundTo: "@acme/other" })), "imported:media/list", {}))).toBe("imported")
  })

  it("ui.remote.close wins over the agreement, and ui.remote.open adds nothing to it", () => {
    expect(reasonOf(decideOwnerTool(withImported({ close: ["imported:media/list"] }), "imported:media/list", {}))).toBe("closed_by_app")
    expect(reasonOf(decideOwnerTool(withImported({ open: ["imported:media/write"] }), "imported:media/write", {}))).toBe("imported")
    expect(remoteOpenProblem(withImported(), "imported:media/list")).toMatch(/imported/)
  })

  it("a page-only tool stays page-only, and cross-app calls never use the agreement", () => {
    expect(reasonOf(decideOwnerTool(withImported({ pageTools: ["imported:media/list"] }), "imported:media/list", {}))).toBe("page_only")
    expect(reasonOf(decideOwnerCrossAppTool(withImported(), "imported:media/list", {}))).toBe("imported")
  })

  it("is judged on the inner tool of an envelope", () => {
    expect(decideOwnerTool(withImported(), "app_tool_call", { tool: "imported:media/list", args: {} }).open).toBe(true)
    expect(decideOwnerTool(withImported(), "app_tool_call", { tool: "imported:media/write", args: {} }).open).toBe(false)
  })

  it("the host's closed set wins: no agreement can name a host tool", () => {
    expect(reasonOf(decideOwnerTool(withImported({ uiTools: ["mcp_imported_call"] }, agreed({ tools: ["list"] })), "mcp_imported_call", {}))).toBe("closed_set")
  })
})
