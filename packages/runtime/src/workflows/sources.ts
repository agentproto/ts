/**
 * The folders and files the daemon reads WORKFLOW.md definitions from, handed
 * to the `@agentproto/workflow/registry` resolver. Read-only.
 *
 * Scopes: registered workspaces (`<ws>/.workflows`, `<ws>/.agentproto/workflows`),
 * installed apps (the workflows each one declares) and the daemon home
 * (`~/.agentproto/workflows`). A workspace an app registered for itself
 * (`ownerApp`) is skipped: the app's own entry covers the same files.
 */

import { basename, join, resolve } from "node:path"
import { scanWorkflowScopes, type WorkflowRegistry, type WorkflowScopeRoot } from "@agentproto/workflow/registry"
import { agentprotoHome } from "../agentproto-home.js"
import type { InstalledApp } from "../apps/registry.js"
import { loadWorkspacesConfigSync, sanitizeSlug, type WorkspaceEntry } from "../config/workspaces-config.js"

export interface WorkflowSourcesDeps {
  /** Installed apps; a source that cannot be read yields none. */
  apps: () => readonly Pick<InstalledApp, "appId" | "workflows">[]
  /** Registered workspaces. Default: the daemon's workspaces file; an unreadable file yields none. */
  workspaces?: () => readonly Pick<WorkspaceEntry, "slug" | "path" | "ownerApp">[]
  /** A workspace served directly by the daemon may be absent from the registration file. */
  servedWorkspace?: string
  /** Folder of daemon-created workflows. Default: `<agentproto home>/workflows`. */
  homeDir?: () => string
}

function defaultWorkspaces(): readonly WorkspaceEntry[] {
  try {
    return loadWorkspacesConfigSync().workspaces
  } catch {
    return []
  }
}

export function workflowScopeRoots(deps: WorkflowSourcesDeps): WorkflowScopeRoot[] {
  const roots: WorkflowScopeRoot[] = []
  const workspaces = [...(deps.workspaces ?? defaultWorkspaces)()]
  if (deps.servedWorkspace !== undefined) {
    const path = resolve(deps.servedWorkspace)
    if (!workspaces.some(ws => resolve(ws.path) === path)) {
      const base = sanitizeSlug(basename(path))
      let slug = base
      for (let suffix = 2; workspaces.some(ws => ws.slug === slug); suffix++) {
        const ending = `-${suffix}`
        slug = base.slice(0, 64 - ending.length) + ending
      }
      workspaces.push({ path, slug })
    }
  }
  for (const ws of workspaces) {
    if (ws.ownerApp !== undefined) continue
    roots.push({ scope: "workspace", owner: ws.slug, dir: join(ws.path, ".workflows") })
    roots.push({ scope: "workspace", owner: ws.slug, dir: join(ws.path, ".agentproto", "workflows") })
  }
  for (const app of deps.apps()) {
    if (app.workflows.length > 0) roots.push({ scope: "app", owner: app.appId, files: app.workflows.map(w => w.path) })
  }
  roots.push({ scope: "created", dir: (deps.homeDir ?? (() => join(agentprotoHome(), "workflows")))() })
  return roots
}

export function scanDaemonWorkflows(deps: WorkflowSourcesDeps): WorkflowRegistry {
  return scanWorkflowScopes(workflowScopeRoots(deps))
}
