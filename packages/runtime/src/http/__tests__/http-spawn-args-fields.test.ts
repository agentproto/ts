/**
 * Characterization of the `POST /sessions/agent` body-field parsers reached
 * through `buildSpawnSessionHttpArgs`: the lenient object fields that the
 * other spawn-mapper suites don't pin (orchestrator, worktree, options, route,
 * access, inference, restartPolicy, preflight, appServe, mcpServers) and the
 * tolerant boolean flags. Each case pins both the accepted shapes (incl. the
 * JSON-stringified form) and the "drop, never guess" rule for junk.
 */

import { describe, expect, it } from "vitest"
import { buildSpawnSessionHttpArgs } from "../http-server.js"

const map = (b: Record<string, unknown>) => buildSpawnSessionHttpArgs(b, "x")

describe("buildSpawnSessionHttpArgs — lenient object fields", () => {
  it("orchestrator: boolean, object (unknown keys dropped), stringified, junk", () => {
    expect(map({ orchestrator: true }).orchestrator).toBe(true)
    expect(map({ orchestrator: false }).orchestrator).toBe(false)
    expect(
      map({ orchestrator: { tools: ["a", 1, "b"], maxDepth: 2, maxChildren: 3, extra: 1 } }).orchestrator,
    ).toEqual({ tools: ["a", "b"], maxDepth: 2, maxChildren: 3 })
    expect(map({ orchestrator: '{"maxDepth":4}' }).orchestrator).toEqual({ maxDepth: 4 })
    expect(map({ orchestrator: "true" }).orchestrator).toBe(true)
    expect(map({ orchestrator: [1] })).not.toHaveProperty("orchestrator")
    expect(map({ orchestrator: "nope" })).not.toHaveProperty("orchestrator")
  })

  it("worktree: boolean, string boolean, object reduced to known keys", () => {
    expect(map({ worktree: true }).worktree).toBe(true)
    expect(map({ worktree: "false" }).worktree).toBe(false)
    expect(
      map({ worktree: { slug: "s", base: "main", async: true, stallTimeoutMs: 5, maxMs: -1, junk: 1 } }).worktree,
    ).toEqual({ slug: "s", base: "main", async: true, stallTimeoutMs: 5 })
    expect(map({ worktree: '{"slug":"x","maxMs":10}' }).worktree).toEqual({ slug: "x", maxMs: 10 })
    expect(map({ worktree: 3 })).not.toHaveProperty("worktree")
  })

  it("options: keeps only primitive values", () => {
    expect(map({ options: { a: 1, b: "s", c: true, d: { x: 1 }, e: null } }).options).toEqual({
      a: 1,
      b: "s",
      c: true,
    })
    expect(map({ options: '{"base_url":"http://h"}' }).options).toEqual({ base_url: "http://h" })
    expect(map({ options: [1, 2] })).not.toHaveProperty("options")
  })

  it("route: requires a non-empty gateway; empty baseUrl dropped", () => {
    expect(map({ route: { gateway: "g", baseUrl: "" } }).route).toEqual({ gateway: "g" })
    expect(map({ route: '{"gateway":"g","baseUrl":"http://b"}' }).route).toEqual({
      gateway: "g",
      baseUrl: "http://b",
    })
    expect(map({ route: { gateway: "" } })).not.toHaveProperty("route")
  })

  it("access: profileRef / non-empty profileRefs; nothing usable drops the field", () => {
    expect(map({ access: { profileRef: "p", profileRefs: ["a", "", 2] } }).access).toEqual({
      profileRef: "p",
      profileRefs: ["a"],
    })
    expect(map({ access: { profileRefs: [] } })).not.toHaveProperty("access")
    expect(map({ access: '{"profileRef":"q"}' }).access).toEqual({ profileRef: "q" })
  })

  it("inference: string force, bounded headroomPct, empty strings dropped", () => {
    expect(
      map({ inference: { endpoint: "e", model: "", force: "true", headroomPct: "20" } }).inference,
    ).toEqual({ endpoint: "e", force: true, headroomPct: 20 })
    expect(map({ inference: { headroomPct: 96, force: "maybe" } }).inference).toEqual({})
    expect(map({ inference: "junk" })).not.toHaveProperty("inference")
  })

  it("restartPolicy: all required fields or nothing; unknown `on` values filtered", () => {
    const full = {
      on: ["crashed", "bogus", "sandbox-gone"],
      maxRetries: 3,
      windowMs: 1000,
      baseDelayMs: 10,
      factor: 2,
      maxDelayMs: 100,
      resume: false,
    }
    expect(map({ restartPolicy: full }).restartPolicy).toEqual({ ...full, on: ["crashed", "sandbox-gone"] })
    expect(map({ restartPolicy: JSON.stringify({ ...full, resume: undefined }) }).restartPolicy).toEqual({
      on: ["crashed", "sandbox-gone"],
      maxRetries: 3,
      windowMs: 1000,
      baseDelayMs: 10,
      factor: 2,
      maxDelayMs: 100,
    })
    expect(map({ restartPolicy: { ...full, factor: "2" } })).not.toHaveProperty("restartPolicy")
    expect(map({ restartPolicy: { ...full, on: ["bogus"] } })).not.toHaveProperty("restartPolicy")
  })

  it("preflight: non-empty strings only; empty or malformed drops it", () => {
    expect(map({ preflight: ["a", "", 3, "b"] }).preflight).toEqual(["a", "b"])
    expect(map({ preflight: '["c"]' }).preflight).toEqual(["c"])
    expect(map({ preflight: "[not json" })).not.toHaveProperty("preflight")
    expect(map({ preflight: [] })).not.toHaveProperty("preflight")
  })

  it("appServe: requires dir, validates port, defaults it", () => {
    const parsed = map({ appServe: { dir: "web" } }).appServe
    expect(parsed?.dir).toBe("web")
    expect(typeof parsed?.port).toBe("number")
    expect(map({ appServe: '{"dir":"d","port":8080}' }).appServe).toEqual({ dir: "d", port: 8080 })
    expect(map({ appServe: { dir: "d", port: 70000 } })).not.toHaveProperty("appServe")
    expect(map({ appServe: { port: 80 } })).not.toHaveProperty("appServe")
  })

  it("mcpServers: invalid entries dropped, credentials and stdio args kept", () => {
    const servers = map({
      mcpServers: [
        { name: "ok", transport: "http", ref: "r", headers: { a: "b" }, credentialRef: "c" },
        { name: "bad-transport", transport: "ws" },
        { transport: "http" },
        { name: "std", transport: "stdio", args: ["--x"], env: { K: "V" }, headers: { n: 1 } },
        null,
      ],
    }).mcpServers
    expect(servers).toEqual([
      { name: "ok", transport: "http", ref: "r", headers: { a: "b" }, credentialRef: "c" },
      { name: "std", transport: "stdio", args: ["--x"], env: { K: "V" } },
    ])
    expect(map({ mcpServers: "{}" })).not.toHaveProperty("mcpServers")
  })
})

describe("buildSpawnSessionHttpArgs — tolerant boolean flags", () => {
  it("dedupe / trace / notifyParentOnCrash forward true and false", () => {
    for (const key of ["dedupe", "trace", "notifyParentOnCrash"] as const) {
      expect(map({ [key]: "false" })[key]).toBe(false)
      expect(map({ [key]: true })[key]).toBe(true)
      expect(map({ [key]: "yes" })).not.toHaveProperty(key)
    }
  })

  it("permissionHold / allowSharedCwd / keepAlive forward only true", () => {
    for (const key of ["permissionHold", "allowSharedCwd", "keepAlive"] as const) {
      expect(map({ [key]: "true" })[key]).toBe(true)
      expect(map({ [key]: false })).not.toHaveProperty(key)
    }
  })

  it("sentinel forwards only an explicit opt-out", () => {
    expect(map({ sentinel: "false" }).sentinel).toBe(false)
    expect(map({ sentinel: true })).not.toHaveProperty("sentinel")
  })

  it("harness resolution: adapter wins as given, deprecated `adapter` body key warns", () => {
    const args = map({ adapter: "y" })
    expect(args.adapter).toBe("x")
    expect(args.harness).toBe("x")
    expect(args.harnessWarnings?.some(w => w.startsWith("POST /sessions/agent: "))).toBe(true)
  })
})

describe("buildSpawnSessionHttpArgs — notifyParent", () => {
  it("accepts an array, a JSON array string, or a comma-separated string", () => {
    expect(map({ notifyParent: ["turn-end"] }).notifyParent).toEqual(["turn-end"])
    expect(map({ notifyParent: '["awaiting-input"]' }).notifyParent).toEqual(["awaiting-input"])
    expect(map({ notifyParent: "turn-end, exited" }).notifyParent).toEqual(["turn-end", "exited"])
    expect(map({ notifyParent: "nope" })).not.toHaveProperty("notifyParent")
  })

  it("preserves an explicit empty array (off) and drops all-invalid arrays", () => {
    expect(map({ notifyParent: [] }).notifyParent).toEqual([])
    expect(map({ notifyParent: "[]" }).notifyParent).toEqual([])
    expect(map({ notifyParent: ["bogus"] })).not.toHaveProperty("notifyParent")
    expect(map({ notifyParent: "bogus" })).not.toHaveProperty("notifyParent")
  })
})
