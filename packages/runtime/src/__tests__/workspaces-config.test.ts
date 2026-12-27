import { describe, it, expect } from "vitest"
import { resolve } from "node:path"
import { findWorkspaceByPath, type WorkspacesConfig, type WorkspaceEntry } from "../config/workspaces-config.js"

function entry(slug: string, path: string): WorkspaceEntry {
  return { slug, path, addedAt: "", updatedAt: "" }
}

function config(...workspaces: WorkspaceEntry[]): WorkspacesConfig {
  return { version: 1, workspaces }
}

describe("findWorkspaceByPath", () => {
  // resolve() gives a platform-shaped path: on Windows this is C:\... with
  // backslashes, so a nested child catches the old hard-coded "/" check.
  const root = resolve("/tmp/agentproto-ws-test")
  const nestedChild = resolve(root, "packages", "app")
  const nestedWorkspace = resolve(root, "packages")

  it("matches the workspace root and a nested child path", () => {
    const cfg = config(entry("root", root))
    expect(findWorkspaceByPath(cfg, root)?.slug).toBe("root")
    expect(findWorkspaceByPath(cfg, nestedChild)?.slug).toBe("root")
  })

  it("prefers the most specific registered ancestor", () => {
    const cfg = config(entry("root", root), entry("packages", nestedWorkspace))
    expect(findWorkspaceByPath(cfg, nestedChild)?.slug).toBe("packages")
  })

  it("does not match a sibling with a shared prefix", () => {
    const sibling = resolve(root + "-other", "app")
    expect(findWorkspaceByPath(config(entry("root", root)), sibling)).toBeUndefined()
  })
})
