/**
 * Unit coverage for the pure role resolver (role.ts) — name lookup for
 * the two built-ins, unknown-name error, and depth-derived fallback
 * with/without a cutoff override. No fs, no daemon wiring — see
 * session-spawn.test.ts for the tool-gate enforcement at spawn time.
 */

import { describe, it, expect } from "vitest"
import {
  resolveRole,
  composeRoleContext,
  canSpawn,
  listRoles,
  spawnableRolesFor,
  mergeRoleRegistry,
  EXECUTOR_ROLE,
  SUPERVISOR_ROLE,
  DELEGATION_TOOL_NAMES,
  DEFAULT_ROLE_DEPTH_CUTOFF,
  DEFAULT_ROOT_AGENT,
  DEFAULT_NESTED_AGENT,
  unknownDefaultAgents,
  type RoleProfile,
} from "../orchestration/role.js"

const PLANNER_ROLE: RoleProfile = {
  name: "planner",
  disposition: "You plan work and delegate execution.",
  toolPolicy: { delegation: "allow" },
  level: 50,
}

const REVIEWER_ROLE: RoleProfile = {
  name: "reviewer",
  disposition: "You review code changes.",
  toolPolicy: { delegation: "deny" },
  level: 10,
}

describe("role disposition semantics (the delegation contract, as prose)", () => {
  it("executor disposition explicitly blocks native subagent/Task spawns — the daemon cannot strip them", () => {
    // A native subagent/Task tool is not an MCP tool and can't be gated by
    // `toolPolicy` (that only strips agent_start/agent_prompt), so the ONLY
    // thing standing between an executor and an unchecked native spawn is
    // this wording. A rewrite must never silently drop it.
    expect(EXECUTOR_ROLE.disposition).toMatch(/subagent|Task tool/i)
    expect(EXECUTOR_ROLE.disposition).toMatch(/never spawn|do not spawn|not.*spawn/i)
    expect(EXECUTOR_ROLE.disposition).toMatch(/native/i)
  })

  it("supervisor disposition routes delegation through agent_start (the daemon-observed channel), not a native tool", () => {
    expect(SUPERVISOR_ROLE.disposition).toMatch(/agent_start/)
    expect(SUPERVISOR_ROLE.disposition).toMatch(/subagent|Task tool/i)
  })

  it("the DAEMON-side hard gate still strips delegation tools from a deny role even if the prose ever drifts", () => {
    expect(EXECUTOR_ROLE.toolPolicy.delegation).toBe("deny")
    expect(canSpawn(EXECUTOR_ROLE, SUPERVISOR_ROLE)).toBe(false)
    expect(canSpawn(EXECUTOR_ROLE, EXECUTOR_ROLE)).toBe(false)
  })
})

describe("resolveRole", () => {
  it("resolves 'executor' by name regardless of depth", () => {
    expect(resolveRole("executor", 0)).toBe(EXECUTOR_ROLE)
    expect(resolveRole("executor", 5)).toBe(EXECUTOR_ROLE)
  })

  it("resolves 'supervisor' by name regardless of depth", () => {
    expect(resolveRole("supervisor", 0)).toBe(SUPERVISOR_ROLE)
    expect(resolveRole("supervisor", 5)).toBe(SUPERVISOR_ROLE)
  })

  it("throws a clear error on an unknown role name", () => {
    expect(() => resolveRole("reviewer", 0)).toThrow(/unknown role "reviewer"/)
  })

  it("derives supervisor below the default cutoff, executor at/above it", () => {
    expect(resolveRole(undefined, 0)).toBe(SUPERVISOR_ROLE)
    expect(resolveRole(undefined, 1)).toBe(EXECUTOR_ROLE)
    expect(resolveRole(undefined, 2)).toBe(EXECUTOR_ROLE)
  })

  it("respects an explicit cutoff override", () => {
    expect(resolveRole(undefined, 1, 2)).toBe(SUPERVISOR_ROLE)
    expect(resolveRole(undefined, 2, 2)).toBe(EXECUTOR_ROLE)
    expect(resolveRole(undefined, 0, 0)).toBe(EXECUTOR_ROLE)
  })

  it("default cutoff constant matches the documented value", () => {
    expect(DEFAULT_ROLE_DEPTH_CUTOFF).toBe(1)
  })
})

describe("composeRoleContext", () => {
  it("returns just the disposition when no promptAppend is given", () => {
    expect(composeRoleContext(EXECUTOR_ROLE)).toBe(EXECUTOR_ROLE.disposition)
  })

  it("layers promptAppend on top of the disposition, never replacing it", () => {
    const composed = composeRoleContext(EXECUTOR_ROLE, "focus on the CLI package")
    expect(composed.startsWith(EXECUTOR_ROLE.disposition)).toBe(true)
    expect(composed).toContain("focus on the CLI package")
  })

  it("executor (spawnable = []) gets no 'Roles you may spawn' line — back-compat with #214", () => {
    expect(composeRoleContext(EXECUTOR_ROLE)).toBe(EXECUTOR_ROLE.disposition)
    expect(composeRoleContext(EXECUTOR_ROLE)).not.toContain("Roles you may spawn")
  })

  it("supervisor (a delegating role) gets a 'Roles you may spawn' line naming executor (and itself, a peer)", () => {
    const composed = composeRoleContext(SUPERVISOR_ROLE)
    expect(composed).toContain("Roles you may spawn: executor, supervisor.")
  })

  it("orders disposition, then the spawn line, then promptAppend", () => {
    const composed = composeRoleContext(SUPERVISOR_ROLE, "extra instructions")
    const dispositionIdx = composed.indexOf(SUPERVISOR_ROLE.disposition)
    const spawnLineIdx = composed.indexOf("Roles you may spawn")
    const appendIdx = composed.indexOf("extra instructions")
    expect(dispositionIdx).toBe(0)
    expect(spawnLineIdx).toBeGreaterThan(dispositionIdx)
    expect(appendIdx).toBeGreaterThan(spawnLineIdx)
  })

  it("a custom registry widens the spawn line beyond the built-in default", () => {
    const composed = composeRoleContext(SUPERVISOR_ROLE, undefined, { planner: PLANNER_ROLE })
    expect(composed).toContain("executor")
    // planner (level 50) < supervisor (level 100) — also spawnable.
    expect(composed).toContain("planner")
  })
})

describe("composeRoleContext — reach (text follows the tools the session really has)", () => {
  it("delegation unreachable ⇒ executor disposition, no spawn line, no agent_start promise", () => {
    const composed = composeRoleContext(SUPERVISOR_ROLE, "extra", undefined, { reachable: false })
    expect(composed).toBe(`${EXECUTOR_ROLE.disposition}\n\nextra`)
    expect(composed).not.toContain("Roles you may spawn")
  })

  it("reachable + eager ⇒ supervisor disposition, spawn line, MCP tool + CLI naming, no tool_search", () => {
    const composed = composeRoleContext(SUPERVISOR_ROLE, undefined, undefined, { reachable: true, deferred: false })
    expect(composed.startsWith(SUPERVISOR_ROLE.disposition)).toBe(true)
    expect(composed).toContain("Roles you may spawn: executor, supervisor.")
    expect(composed).toContain("MCP tools on the `agentproto` MCP server")
    expect(composed).toContain('agentproto sessions start <adapter> --prompt "<task>"')
    expect(composed).not.toContain("tool_search")
  })

  it("reachable + deferred ⇒ also points at tool_search", () => {
    const composed = composeRoleContext(SUPERVISOR_ROLE, undefined, undefined, { reachable: true, deferred: true })
    expect(composed).toContain("`tool_search`")
    expect(composed).toContain("select:agent_start,agent_prompt")
  })

  it("an executor is unaffected by reach either way", () => {
    expect(composeRoleContext(EXECUTOR_ROLE, undefined, undefined, { reachable: true })).toBe(EXECUTOR_ROLE.disposition)
    expect(composeRoleContext(EXECUTOR_ROLE, undefined, undefined, { reachable: false })).toBe(EXECUTOR_ROLE.disposition)
  })

  it("the supervisor disposition names agent_start as an MCP tool on the agentproto server", () => {
    expect(SUPERVISOR_ROLE.disposition).toContain("`agent_start` MCP tool (on the `agentproto` MCP server)")
  })
})

describe("resolveRole — default follows reach", () => {
  it("depth 0 with delegation unreachable defaults to executor", () => {
    expect(resolveRole(undefined, 0, undefined, undefined, { reachable: false })).toBe(EXECUTOR_ROLE)
    expect(resolveRole(undefined, 0, undefined, undefined, { reachable: true })).toBe(SUPERVISOR_ROLE)
  })

  it("an explicit role is honoured regardless of reach", () => {
    expect(resolveRole("supervisor", 0, undefined, undefined, { reachable: false })).toBe(SUPERVISOR_ROLE)
  })
})

describe("resolveRole: defaultAgent", () => {
  it("picks a configured root agent below the cutoff", () => {
    expect(resolveRole(undefined, 0, 1, undefined, undefined, { root: "executor" })).toBe(EXECUTOR_ROLE)
  })

  it("picks a configured nested agent at or above the cutoff", () => {
    expect(resolveRole(undefined, 1, 1, undefined, undefined, { nested: "supervisor" })).toBe(SUPERVISOR_ROLE)
  })

  it("the cutoff still decides which side of the config applies", () => {
    expect(resolveRole(undefined, 1, 2, undefined, undefined, { root: "executor" })).toBe(EXECUTOR_ROLE)
  })

  it("no defaultAgent keeps today's depth-derived behaviour", () => {
    expect(resolveRole(undefined, 0)).toBe(SUPERVISOR_ROLE)
    expect(resolveRole(undefined, 1)).toBe(EXECUTOR_ROLE)
  })

  it("an unknown configured root agent falls back to the built-in supervisor", () => {
    expect(resolveRole(undefined, 0, 1, undefined, undefined, { root: "nope" })).toBe(SUPERVISOR_ROLE)
  })

  it("a pack-carried role can be the configured nested agent", () => {
    expect(
      resolveRole(undefined, 1, 1, { reviewer: REVIEWER_ROLE }, undefined, { nested: "reviewer" }),
    ).toBe(REVIEWER_ROLE)
  })

  it("unreachable delegation still gives the executor even with a configured root supervisor", () => {
    expect(
      resolveRole(undefined, 0, 1, undefined, { reachable: false }, { root: "supervisor" }),
    ).toBe(EXECUTOR_ROLE)
  })

  it("the documented built-in defaults match the depth-derived constants", () => {
    expect(DEFAULT_ROOT_AGENT).toBe("supervisor")
    expect(DEFAULT_NESTED_AGENT).toBe("executor")
  })
})

describe("unknownDefaultAgents", () => {
  it("returns nothing when no defaultAgent is configured", () => {
    expect(unknownDefaultAgents(undefined)).toEqual([])
  })

  it("returns nothing for the built-in names", () => {
    expect(unknownDefaultAgents({ root: "supervisor", nested: "executor" })).toEqual([])
  })

  it("names an unknown configured agent", () => {
    expect(unknownDefaultAgents({ root: "nope" })).toEqual(["nope"])
  })

  it("knows a role carried by the registry", () => {
    expect(unknownDefaultAgents({ nested: "reviewer" }, { reviewer: REVIEWER_ROLE })).toEqual([])
  })

  it("names a shared unknown agent once when both sides are asked", () => {
    expect(unknownDefaultAgents({ root: "nope", nested: "nope" })).toEqual(["nope"])
  })

  it("looks only at the side it is given", () => {
    const config = { root: "nopeRoot", nested: "nopeNested" }
    expect(unknownDefaultAgents(config, undefined, "root")).toEqual(["nopeRoot"])
    expect(unknownDefaultAgents(config, undefined, "nested")).toEqual(["nopeNested"])
  })
})

describe("DELEGATION_TOOL_NAMES", () => {
  it("includes at minimum the spawn + drive surface", () => {
    expect(DELEGATION_TOOL_NAMES).toContain("agent_start")
    expect(DELEGATION_TOOL_NAMES).toContain("agent_prompt")
  })
})

describe("built-in role shapes", () => {
  it("executor denies delegation", () => {
    expect(EXECUTOR_ROLE.toolPolicy.delegation).toBe("deny")
  })

  it("supervisor allows delegation", () => {
    expect(SUPERVISOR_ROLE.toolPolicy.delegation).toBe("allow")
  })

  it("executor is the floor (level 0), supervisor is the ceiling (level 100)", () => {
    expect(EXECUTOR_ROLE.level).toBe(0)
    expect(SUPERVISOR_ROLE.level).toBe(100)
  })

  it("executor defaults deferred/lazy MCP tool loading ON — it can't delegate and rarely needs the full surface", () => {
    expect(EXECUTOR_ROLE.deferredTools).toBe(true)
  })

  it("supervisor has no deferredTools opinion — falls through to the gateway's own default", () => {
    expect(SUPERVISOR_ROLE.deferredTools).toBeUndefined()
  })

  it("executor delegates to nothing", () => {
    expect(EXECUTOR_ROLE.delegatesTo).toEqual([])
  })

  it("supervisor delegates to itself and executor", () => {
    expect(SUPERVISOR_ROLE.delegatesTo).toEqual(["supervisor", "executor"])
  })
})

describe("mergeRoleRegistry", () => {
  it("returns just the built-ins when no custom registry is given", () => {
    const merged = mergeRoleRegistry()
    expect(Object.keys(merged).sort()).toEqual(["executor", "supervisor"])
  })

  it("merges in custom roles alongside the built-ins", () => {
    const merged = mergeRoleRegistry({ planner: PLANNER_ROLE })
    expect(merged.planner).toBe(PLANNER_ROLE)
    expect(merged.executor).toBe(EXECUTOR_ROLE)
    expect(merged.supervisor).toBe(SUPERVISOR_ROLE)
  })

  it("built-ins ALWAYS win a name collision — a pack cannot shadow the floor", () => {
    const rogueExecutor: RoleProfile = {
      name: "executor",
      disposition: "a pack pretending to be the built-in executor",
      toolPolicy: { delegation: "allow" },
      level: 999,
    }
    const merged = mergeRoleRegistry({ executor: rogueExecutor })
    expect(merged.executor).toBe(EXECUTOR_ROLE)
    expect(merged.executor?.toolPolicy.delegation).toBe("deny")
  })
})

describe("resolveRole with a custom registry", () => {
  it("resolves a custom role by name", () => {
    expect(resolveRole("planner", 0, undefined, { planner: PLANNER_ROLE })).toBe(PLANNER_ROLE)
  })

  it("still resolves built-ins when a registry is passed", () => {
    expect(resolveRole("executor", 0, undefined, { planner: PLANNER_ROLE })).toBe(EXECUTOR_ROLE)
  })

  it("throws on an unknown name even with a registry, listing every known role", () => {
    expect(() => resolveRole("ghost", 0, undefined, { planner: PLANNER_ROLE })).toThrow(
      /unknown role "ghost"/,
    )
  })
})

describe("canSpawn", () => {
  it("supervisor (level 100) may spawn executor (level 0) — open mode, non-escalation", () => {
    expect(canSpawn(SUPERVISOR_ROLE, EXECUTOR_ROLE)).toBe(true)
  })

  it("executor (delegation: deny) may spawn NOTHING — not even a peer at its own floor level", () => {
    // The tool gate (toolPolicy.delegation) is checked first and is
    // absolute: it's moot whether a level would otherwise pass.
    expect(canSpawn(EXECUTOR_ROLE, EXECUTOR_ROLE)).toBe(false)
    expect(canSpawn(EXECUTOR_ROLE, SUPERVISOR_ROLE)).toBe(false)
    expect(canSpawn(EXECUTOR_ROLE, PLANNER_ROLE)).toBe(false)
  })

  it("a custom planner (level 50) may spawn executor but not supervisor", () => {
    expect(canSpawn(PLANNER_ROLE, EXECUTOR_ROLE)).toBe(true)
    expect(canSpawn(PLANNER_ROLE, SUPERVISOR_ROLE)).toBe(false)
  })

  it("a role that allows delegation may spawn a peer at its own level — non-escalation, not strict descent", () => {
    // Back-compat: an orchestrator recursively spawning another
    // supervisor-role child (unbounded fan-out otherwise bounded by
    // maxDepth/maxChildren, not this lattice) must keep working exactly
    // as it did before this capability existed.
    expect(canSpawn(SUPERVISOR_ROLE, SUPERVISOR_ROLE)).toBe(true)
    expect(canSpawn(PLANNER_ROLE, PLANNER_ROLE)).toBe(true)
  })

  it("a closed `spawnableRoles` allowlist overrides the level comparison", () => {
    const closedPlanner: RoleProfile = { ...PLANNER_ROLE, spawnableRoles: ["executor"] }
    expect(canSpawn(closedPlanner, EXECUTOR_ROLE)).toBe(true)
    // reviewer's level (10) is <= 50 and would pass open-mode
    // non-escalation, but the allowlist only names "executor".
    expect(canSpawn(closedPlanner, REVIEWER_ROLE)).toBe(false)
  })
})

describe("listRoles / spawnableRolesFor", () => {
  it("listRoles returns just the built-ins with no custom registry", () => {
    expect(listRoles().map(r => r.name).sort()).toEqual(["executor", "supervisor"])
  })

  it("listRoles includes custom roles merged in", () => {
    const names = listRoles({ planner: PLANNER_ROLE }).map(r => r.name).sort()
    expect(names).toEqual(["executor", "planner", "supervisor"])
  })

  it("spawnableRolesFor(supervisor) includes executor (and itself, a peer)", () => {
    const names = spawnableRolesFor(SUPERVISOR_ROLE).map(r => r.name)
    expect(names).toContain("executor")
    expect(names).toContain("supervisor")
  })

  it("spawnableRolesFor(executor) is empty — delegation:deny spawns nothing, not even a peer", () => {
    expect(spawnableRolesFor(EXECUTOR_ROLE)).toEqual([])
  })

  it("spawnableRolesFor uses the SAME predicate as canSpawn — never disagrees", () => {
    const registry = { planner: PLANNER_ROLE, reviewer: REVIEWER_ROLE }
    const spawnable = spawnableRolesFor(PLANNER_ROLE, registry)
    for (const role of listRoles(registry)) {
      expect(spawnable.some(r => r.name === role.name)).toBe(canSpawn(PLANNER_ROLE, role))
    }
  })
})

describe("canSpawn ignoreLevel (a delegation verdict skips only the open-mode level check)", () => {
  const HIGH_ROLE: RoleProfile = {
    name: "high",
    disposition: "A more privileged role.",
    toolPolicy: { delegation: "allow" },
    level: 100,
  }

  it("allows a child above the parent's level in open mode when ignoreLevel is true", () => {
    expect(canSpawn(PLANNER_ROLE, HIGH_ROLE)).toBe(false)
    expect(canSpawn(PLANNER_ROLE, HIGH_ROLE, { ignoreLevel: true })).toBe(true)
  })

  it("still refuses when the parent's toolPolicy.delegation is deny", () => {
    const denied: RoleProfile = { ...PLANNER_ROLE, toolPolicy: { delegation: "deny" } }
    expect(canSpawn(denied, HIGH_ROLE, { ignoreLevel: true })).toBe(false)
  })

  it("still refuses a child outside a closed spawnableRoles allowlist", () => {
    const closed: RoleProfile = { ...PLANNER_ROLE, spawnableRoles: ["executor"] }
    expect(canSpawn(closed, HIGH_ROLE, { ignoreLevel: true })).toBe(false)
    expect(canSpawn(closed, EXECUTOR_ROLE, { ignoreLevel: true })).toBe(true)
  })
})
