/**
 * Budget + classification guard for the named MCP surface profiles
 * (`tool-profiles.ts`).
 *
 * The daemon's tool surface is generated (`daemon-tool-names.generated.ts`),
 * so it grows whenever a new `register*Tools` pass lands. A new name that no
 * profile classifies would silently disappear from every narrow surface, so
 * this test fails until its author either adds it to a profile or lists it
 * explicitly in `FULL_ONLY_TOOLS`.
 */

import { BUILTIN_DETACH_NATIVE_TOOLS } from "../../tool-jobs/detach-config.js"
import { describe, expect, it } from "vitest"
import { DAEMON_TOOL_NAMES } from "../daemon-tool-names.generated.js"
import {
  ADMIN_PROFILE_TOOLS,
  ALWAYS_ON_TOOLS,
  ANTIGRAVITY_PROFILE_TOOLS,
  APP_UI_TOOL_WILDCARD,
  APPS_PROFILE_TOOLS,
  CLASSIFIED_TOOL_NAMES,
  CORE_PROFILE_TOOLS,
  FULL_ONLY_TOOLS,
  PROFILE_TOOLS,
  parseToolProfileList,
  profilesExposingTool,
  resolveToolProfileAllowSet,
  resolveToolProfileSelection,
  antigravitySurfaceProfile,
  type ToolProfileName,
} from "../tool-profiles.js"

const generated: ReadonlySet<string> = new Set(DAEMON_TOOL_NAMES)

function exactNames(names: readonly string[]): string[] {
  return names.filter(name => !name.endsWith("*"))
}

function expectAllGenerated(names: readonly string[], label: string): void {
  const unknown = exactNames(names).filter(name => !generated.has(name))
  expect(unknown, `${label} names that are not in daemon-tool-names.generated.ts`).toEqual([])
}

describe("profiles that expose a detachable tool also expose tool_job_get", () => {
  it("a job id is never handed out on a surface that cannot read it", () => {
    for (const [name, tools] of Object.entries(PROFILE_TOOLS)) {
      if (!BUILTIN_DETACH_NATIVE_TOOLS.some(t => tools.includes(t))) continue
      expect(tools, `profile ${name}`).toContain("tool_job_get")
    }
  })
})

describe("MCP surface profile budgets", () => {
  it("keeps core at 30 to 47 tools", () => {
    expect(CORE_PROFILE_TOOLS.length).toBeGreaterThanOrEqual(30)
    // 47, not 46: page_render, the daemon-side screenshot/PDF relay an agent
    // calls instead of launching a browser its own sandbox would kill.
    expect(CORE_PROFILE_TOOLS.length).toBeLessThanOrEqual(47)
  })

  it("keeps orchestrator at 45 tools or fewer", () => {
    expect(PROFILE_TOOLS.orchestrator.length).toBeLessThanOrEqual(45)
  })

  it("keeps apps at 45 entries or fewer, including the dynamic panel wildcard", () => {
    expect(PROFILE_TOOLS.apps).toContain(APP_UI_TOOL_WILDCARD)
    expect(PROFILE_TOOLS.apps.length).toBeLessThanOrEqual(45)
  })

  it("keeps admin at 105 tools or fewer", () => {
    // 101, not 100: cron_get is the read-one-job companion of cron_list, it is
    // small, and the profile grows by exactly one tool for it.
    // 105, not 101: setup_site_provider and the three site verbs
    // (site_publish, site_status, site_stop) join their tunnel twins. They
    // belong to a curated profile rather than to full only, because publishing
    // a site is what an admin-profile agent is asked to do; the read-only
    // list_site_adapters stays in the full-only list, as list_tunnel_adapters
    // does.
    expect(PROFILE_TOOLS.admin.length).toBeLessThanOrEqual(105)
  })

  it("keeps the antigravity surface inside the curated control set", () => {
    expect(PROFILE_TOOLS.antigravity.length).toBeLessThanOrEqual(45)
    for (const name of [
      "agent_start",
      "agent_prompt",
      "session_list",
      "session_tree",
      "session_monitor",
      "session_events_poll",
      "message_send",
      "message_parent",
      "policy_attach",
      "task_list",
      "task_update",
    ]) {
      expect(ANTIGRAVITY_PROFILE_TOOLS, name).toContain(name)
    }
    for (const bulky of ["cron_create", "cron_update", "workflow_start", "app_install", "user_preset_save"]) {
      expect(ANTIGRAVITY_PROFILE_TOOLS, bulky).not.toContain(bulky)
    }
  })

  it("never duplicates a name inside a profile", () => {
    for (const [label, names] of Object.entries({
      core: CORE_PROFILE_TOOLS,
      orchestrator: PROFILE_TOOLS.orchestrator,
      antigravity: ANTIGRAVITY_PROFILE_TOOLS,
      apps: APPS_PROFILE_TOOLS,
      admin: ADMIN_PROFILE_TOOLS,
      delegate: PROFILE_TOOLS.delegate,
      fullOnly: FULL_ONLY_TOOLS,
    })) {
      expect(new Set(names).size, `${label} repeats a tool name`).toBe(names.length)
    }
  })

  it("only names tools that exist in the generated daemon surface", () => {
    expectAllGenerated(CORE_PROFILE_TOOLS, "core")
    expectAllGenerated(PROFILE_TOOLS.orchestrator, "orchestrator")
    expectAllGenerated(ANTIGRAVITY_PROFILE_TOOLS, "antigravity")
    expectAllGenerated(APPS_PROFILE_TOOLS, "apps")
    expectAllGenerated(ADMIN_PROFILE_TOOLS, "admin")
    expectAllGenerated(FULL_ONLY_TOOLS, "full-only")
    // `approval_decide_delegated` is registered only under ?profile=delegate, so it is not generated.
    expectAllGenerated(PROFILE_TOOLS.delegate.filter(n => n !== "approval_decide_delegated"), "delegate")
  })

  it("classifies every generated daemon tool exactly once across profiles + full-only", () => {
    const missing = DAEMON_TOOL_NAMES.filter(name => !CLASSIFIED_TOOL_NAMES.has(name))
    expect(
      missing,
      "new daemon tool(s) are unclassified: add each to a named profile in " +
        "tool-profiles.ts, or to its explicit FULL_ONLY_TOOLS list if it should " +
        "only exist on the full surface",
    ).toEqual([])

    const stale = [...CLASSIFIED_TOOL_NAMES].filter(name => !generated.has(name))
    expect(
      stale,
      "tool-profiles.ts classifies name(s) no longer in daemon-tool-names.generated.ts",
    ).toEqual([])

    const named = new Set<string>([
      ...CORE_PROFILE_TOOLS,
      ...PROFILE_TOOLS.orchestrator,
      ...APPS_PROFILE_TOOLS,
      ...ADMIN_PROFILE_TOOLS,
    ])
    const overlap = FULL_ONLY_TOOLS.filter(name => named.has(name))
    expect(overlap, "FULL_ONLY_TOOLS entries also belong to a named profile").toEqual([])
  })

  it("classifies harness_list as full-only, mirroring adapter_list", () => {
    expect(FULL_ONLY_TOOLS).toContain("harness_list")
    expect(CORE_PROFILE_TOOLS).not.toContain("harness_list")
    expect(PROFILE_TOOLS.orchestrator).not.toContain("harness_list")
    expect(ANTIGRAVITY_PROFILE_TOOLS).not.toContain("harness_list")
    expect(APPS_PROFILE_TOOLS).not.toContain("harness_list")
    expect(ADMIN_PROFILE_TOOLS).not.toContain("harness_list")
  })

  it("lets full remain unrestricted and composes named profiles", () => {
    expect(resolveToolProfileAllowSet(undefined)).toBeUndefined()
    expect(resolveToolProfileAllowSet(["full"])).toBeUndefined()
    expect(resolveToolProfileAllowSet(["core", "full"])).toBeUndefined()

    const composed = resolveToolProfileAllowSet(["core", "apps"])
    expect(composed).toBeDefined()
    expect(composed!.has("agent_start")).toBe(true)
    expect(composed!.has(APP_UI_TOOL_WILDCARD)).toBe(true)
    expect(composed!.has("cron_list")).toBe(false)
  })

  it("keeps tool_help in the allow set under every named profile", () => {
    for (const profile of ["core", "orchestrator", "antigravity", "apps", "admin"] as const) {
      expect(resolveToolProfileAllowSet([profile])!.has("tool_help"), profile).toBe(true)
    }
  })

  it("reports every always-on tool as exposed by every named profile", () => {
    for (const name of ALWAYS_ON_TOOLS) {
      expect(profilesExposingTool(name)).toEqual(["core", "orchestrator", "antigravity", "apps", "admin", "delegate", "sudo", "full"])
    }
  })

  it("parses comma lists and gives the per-request query precedence over config", () => {
    expect(parseToolProfileList("core, apps,core")).toEqual(["core", "apps"])
    expect(parseToolProfileList("nope")).toBeUndefined()
    expect(resolveToolProfileSelection({ query: ["admin"], config: "core" })).toEqual(["admin"])
    expect(resolveToolProfileSelection({ config: "core,apps" })).toEqual(["core", "apps"])
    expect(resolveToolProfileSelection({ query: ["nope"], config: "admin" })).toEqual(["admin"])
    expect(resolveToolProfileSelection({})).toBeUndefined()
  })

  it("exposes every named profile with a valid profile name", () => {
    const expected: ToolProfileName[] = ["core", "orchestrator", "antigravity", "apps", "admin", "delegate", "sudo"]
    expect(Object.keys(PROFILE_TOOLS).sort()).toEqual([...expected].sort())
  })

  it("selects the antigravity profile only for a local antigravity spawn", () => {
    expect(antigravitySurfaceProfile("antigravity", undefined)).toBe("antigravity")
    expect(antigravitySurfaceProfile("antigravity", { provider: "e2b" })).toBeUndefined()
    expect(antigravitySurfaceProfile("claude-code", undefined)).toBeUndefined()
    expect(antigravitySurfaceProfile("opencode", undefined)).toBeUndefined()
  })
})
