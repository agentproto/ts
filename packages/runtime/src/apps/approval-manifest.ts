/**
 * What an app's manifest says about its own approval requests (APP.md
 * `approvals:`): a category per `kind` or per target, and the requests that
 * are a control. Checked at install, read by the approvals engine.
 */

import type { AppApprovalsDecl } from "@agentproto/app"
import { parseTargetId } from "../permissions/target-id.js"
import { APPROVAL_CATEGORIES, type AppManifestCategories, type ApprovalCategory } from "../approvals/classification.js"
import type { InstalledApp } from "./registry.js"

/** A key is a plain `kind`, or a target of this app (`app:<appId>/…`) or of an import it names. */
function keyError(appId: string, aliases: readonly string[], key: string): string | undefined {
  if (!key.includes(":") && !key.includes("/")) return undefined
  const parsed = parseTargetId(key)
  if (!parsed) return `"${key}" is neither a kind nor a well-formed target`
  if (parsed.space === "app") {
    return parsed.scope === appId ? undefined : `"${key}" names another app's target`
  }
  if (parsed.space === "imported") {
    return aliases.includes(parsed.scope ?? "") ? undefined : `"${key}" names an import this app does not use`
  }
  return `"${key}" is not a target this app may declare`
}

/** The first problem of an `approvals` block, or `undefined` when it is acceptable. */
export function approvalsDeclError(
  appId: string,
  decl: AppApprovalsDecl | undefined,
  app: Pick<InstalledApp, "exposes" | "ui">,
): string | undefined {
  if (!decl) return undefined
  const aliases = [...new Set([...(app.exposes?.tools ?? []).map(t => t.id), ...(app.ui?.tools ?? [])].map(id => /^imported:([^/]+)\//.exec(id)?.[1]).filter((a): a is string => a !== undefined))]
  for (const [key, category] of Object.entries(decl.categories ?? {})) {
    if (!(APPROVAL_CATEGORIES as readonly string[]).includes(category)) return `approvals.categories: unknown category "${category}"`
    const bad = keyError(appId, aliases, key)
    if (bad) return `approvals.categories: ${bad}`
  }
  for (const key of decl.controls ?? []) {
    const bad = keyError(appId, aliases, key)
    if (bad) return `approvals.controls: ${bad}`
  }
  return undefined
}

/** The engine's view of an installed app's manifest (`appManifest`). */
export function appManifestOf(app: Pick<InstalledApp, "approvals"> | undefined): AppManifestCategories | undefined {
  const decl = app?.approvals
  if (!decl) return undefined
  return {
    ...(decl.categories ? { categories: decl.categories as Readonly<Record<string, ApprovalCategory>> } : {}),
    ...(decl.controls ? { controls: decl.controls } : {}),
  }
}

/** The install-time check, from the loaded handle of the app. */
export function approvalsInstallError(handle: {
  id: string
  approvals?: AppApprovalsDecl
  exposes: { tools?: readonly { id: string }[] }
  ui?: { tools?: readonly string[] }
}): string | undefined {
  return approvalsDeclError(handle.id, handle.approvals, {
    ...(handle.exposes.tools?.length ? { exposes: { agents: [], workflows: [], tools: handle.exposes.tools } } : {}),
    ...(handle.ui ? { ui: { path: "", ...(handle.ui.tools ? { tools: handle.ui.tools } : {}) } } : {}),
  } as never)
}
