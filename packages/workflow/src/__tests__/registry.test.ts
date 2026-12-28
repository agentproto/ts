import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { resolveWorkflow, scanWorkflowScopes, type WorkflowScopeRoot } from "../registry/index.js"

const doc = (id: string) =>
  [
    "---",
    `name: ${id} name`,
    `id: ${id}`,
    `description: ${id} description.`,
    "version: 0.1.0",
    "inputs: {}",
    "outputs: {}",
    "steps:",
    "  - id: s",
    "    kind: tool",
    "    tool: noop",
    "---",
    "",
    "## Overview",
    "",
    "Body.",
  ].join("\n")

let tmp: string
const put = (root: string, dir: string, content: string) => {
  mkdirSync(join(tmp, root, dir), { recursive: true })
  writeFileSync(join(tmp, root, dir, "WORKFLOW.md"), content)
}
const root = (scope: WorkflowScopeRoot["scope"], dir: string, owner?: string): WorkflowScopeRoot => ({
  scope,
  dir: join(tmp, dir),
  ...(owner !== undefined ? { owner } : {}),
})

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "wf-registry-"))
})
afterEach(() => rmSync(tmp, { recursive: true, force: true }))

describe("scanWorkflowScopes", () => {
  it("lists one fixture per scope with its owner and metadata, skipping a missing root", () => {
    put("ws", "alpha", doc("alpha"))
    put("app", "beta", doc("beta"))
    put("home", "gamma", doc("gamma"))
    const reg = scanWorkflowScopes([
      root("workspace", "ws", "main"),
      root("app", "app", "my-app"),
      root("created", "home"),
      root("created", "absent"),
    ])
    expect(reg.definitions.map(d => [d.id, d.ref, d.scope, d.status])).toEqual([
      ["alpha", "ws:main/alpha", "workspace", "ok"],
      ["beta", "app:my-app/beta", "app", "ok"],
      ["gamma", "created:gamma", "created", "ok"],
    ])
    expect(reg.definitions[0]).toMatchObject({ name: "alpha name", description: "alpha description.", version: "0.1.0" })
  })

  it("returns a broken file as an error entry without throwing", () => {
    put("ws", "broken", "no frontmatter here")
    put("ws", "ok", doc("ok"))
    const reg = scanWorkflowScopes([root("workspace", "ws", "main")])
    const broken = reg.definitions.find(d => d.id === "broken")!
    expect(broken.status).toBe("error")
    expect(broken.error).toMatch(/frontmatter/)
    expect(reg.definitions.find(d => d.id === "ok")!.status).toBe("ok")
  })

  it("ignores a symlink that leaves the root", () => {
    put("outside", "evil", doc("evil"))
    mkdirSync(join(tmp, "ws", "evil"), { recursive: true })
    symlinkSync(join(tmp, "outside", "evil", "WORKFLOW.md"), join(tmp, "ws", "evil", "WORKFLOW.md"))
    expect(scanWorkflowScopes([root("workspace", "ws", "main")]).definitions).toEqual([])
  })

  it("keeps the app entry when a workspace folder is the same file", () => {
    put("app", "same", doc("same"))
    symlinkSync(join(tmp, "app"), join(tmp, "ws-app"))
    const reg = scanWorkflowScopes([root("workspace", "ws-app", "app-x"), root("app", "app", "x")])
    expect(reg.definitions.map(d => d.ref)).toEqual(["app:x/same"])
  })

  it("keeps refs unique when two folders of a root declare the same id", () => {
    put("ws", "alpha", doc("shared"))
    put("ws", "beta", doc("shared"))
    const reg = scanWorkflowScopes([root("workspace", "ws", "main")])
    expect(reg.definitions.map(d => [d.ref, d.status])).toEqual([
      ["ws:main/shared", "ok"],
      ["ws:main/beta", "error"],
    ])
    expect(reg.definitions[1]!.error).toMatch(/already defined/)
    const r = resolveWorkflow(reg, "ws:main/shared")
    expect(r.ok && r.definition.path).toContain("alpha")
  })

  it("lists a folder-derived entry whose id is not valid ref syntax as non-addressable", () => {
    put("ws", "bad#name", "nothing")
    put("ws", "ok", doc("ok"))
    const reg = scanWorkflowScopes([root("workspace", "ws", "main")])
    const bad = reg.definitions.find(d => d.id === "bad#name")!
    expect(bad).toMatchObject({ status: "error", addressable: false })
    expect(bad.ref).toBeUndefined()
    expect(reg.definitions.find(d => d.id === "ok")).toMatchObject({ status: "ok", addressable: true, ref: "ws:main/ok" })
    expect(resolveWorkflow(reg, "ws:main/bad#name")).toMatchObject({ ok: false, reason: "invalid_ref" })
    expect(resolveWorkflow(reg, "bad#name")).toMatchObject({ ok: false, reason: "invalid_ref" })
  })

  it("marks a duplicate whose folder ref is already taken as non-addressable instead of suffixing it", () => {
    put("ws", "alpha", doc("shared"))
    put("ws", "shared", doc("shared"))
    const reg = scanWorkflowScopes([root("workspace", "ws", "main")])
    expect(reg.definitions.map(d => [d.id, d.ref, d.status, d.addressable])).toEqual([
      ["shared", "ws:main/shared", "ok", true],
      ["shared", undefined, "error", false],
    ])
    expect(reg.definitions.every(d => d.ref === undefined || /^(?:(?:ws|app):[^/:#]+\/[^/:#]+|created:[^/:#]+)$/.test(d.ref))).toBe(true)
    const r = resolveWorkflow(reg, "shared")
    expect(r.ok && r.definition.path).toContain("alpha")
  })

  it("never lets an error entry win a bare id over a valid one", () => {
    put("ws", "alpha", doc("shared"))
    put("ws", "beta", doc("shared"))
    put("app", "gamma", doc("beta"))
    const reg = scanWorkflowScopes([root("workspace", "ws", "main"), root("app", "app", "x")])
    const r = resolveWorkflow(reg, "beta")
    expect(r.ok && r.definition.ref).toBe("app:x/beta")
    expect(reg.definitions.find(d => d.ref === "ws:main/beta")!.shadowed).toEqual([])
  })

  it("does not list a shadow when the winning bare id is ambiguous", () => {
    put("app", "dup", doc("dup"))
    put("app2", "dup", doc("dup"))
    put("home", "dup", doc("dup"))
    const reg = scanWorkflowScopes([root("app", "app", "a1"), root("app", "app2", "a2"), root("created", "home")])
    expect(reg.definitions.every(d => d.shadowed.length === 0)).toBe(true)
  })

  it("reads the files an owner declares one by one, wherever they live", () => {
    put("elsewhere", "one", doc("one"))
    put("elsewhere", "bad", "nothing")
    const reg = scanWorkflowScopes([
      {
        scope: "app",
        owner: "x",
        files: [join(tmp, "elsewhere", "one", "WORKFLOW.md"), join(tmp, "elsewhere", "bad", "WORKFLOW.md"), join(tmp, "elsewhere", "gone", "WORKFLOW.md")],
      },
    ])
    expect(reg.definitions.map(d => [d.ref, d.status])).toEqual([
      ["app:x/one", "ok"],
      ["app:x/bad", "error"],
    ])
  })

  it("lists a shadowed duplicate under the winner", () => {
    put("ws", "dup", doc("dup"))
    put("app", "dup", doc("dup"))
    put("home", "dup", doc("dup"))
    const reg = scanWorkflowScopes([root("created", "home"), root("app", "app", "x"), root("workspace", "ws", "main")])
    expect(reg.definitions.map(d => d.ref)).toEqual(["ws:main/dup", "app:x/dup", "created:dup"])
    expect(reg.definitions[0]!.shadowed.map(s => s.ref)).toEqual(["app:x/dup", "created:dup"])
    expect(reg.definitions[1]!.shadowed).toEqual([])
  })
})

describe("resolveWorkflow", () => {
  const setup = () => {
    put("ws", "dup", doc("dup"))
    put("app", "dup", doc("dup"))
    put("app", "only-app", doc("only-app"))
    put("app2", "only-app", doc("only-app"))
    return scanWorkflowScopes([root("workspace", "ws", "main"), root("app", "app", "a1"), root("app", "app2", "a2")])
  }

  it("resolves a bare id by precedence workspace > app > created", () => {
    const r = resolveWorkflow(setup(), "dup")
    expect(r.ok && r.definition.ref).toBe("ws:main/dup")
  })

  it("resolves a qualified ref, including a shadowed entry", () => {
    const r = resolveWorkflow(setup(), "app:a1/dup")
    expect(r.ok && r.definition.scope).toBe("app")
  })

  it("refuses a bare id present twice in the same scope", () => {
    expect(resolveWorkflow(setup(), "only-app")).toEqual({
      ok: false,
      reason: "ambiguous",
      ref: "only-app",
      candidates: ["app:a1/only-app", "app:a2/only-app"],
    })
  })

  it("reports an unknown and a malformed ref", () => {
    const reg = setup()
    expect(resolveWorkflow(reg, "nope")).toMatchObject({ ok: false, reason: "not_found" })
    expect(resolveWorkflow(reg, "app:a1/nope")).toMatchObject({ ok: false, reason: "not_found" })
    expect(resolveWorkflow(reg, "a/b")).toMatchObject({ ok: false, reason: "invalid_ref" })
    expect(resolveWorkflow(reg, "  ")).toMatchObject({ ok: false, reason: "invalid_ref" })
    for (const bad of ["ws:main/shared#2", "ws:", "ws:main/", "app:", "created:", "ws:a/b/c"]) {
      expect(resolveWorkflow(reg, bad)).toMatchObject({ ok: false, reason: "invalid_ref" })
    }
  })

  it("resolves an error entry so the caller can show its error", () => {
    put("ws", "bad", "nothing")
    const r = resolveWorkflow(scanWorkflowScopes([root("workspace", "ws", "main")]), "bad")
    expect(r.ok && r.definition.status).toBe("error")
  })
})
