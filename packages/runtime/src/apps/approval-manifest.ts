/**
 * What an app's manifest says about its own approval requests (APP.md
 * `approvals:`): a category per `kind` or per target, and the requests that
 * are a control. Checked at install, read by the approvals engine.
 */

import type { AppApprovalsDecl } from "@agentproto/app"
import { parseTargetId, targetOfKind } from "../permissions/target-id.js"
import { APPROVAL_CATEGORIES, type AppManifestCategories, type ApprovalCategory } from "../approvals/classification.js"
import type { InstalledApp } from "./registry.js"

/**
 * A key is a plain `kind` (no `:` and no `/`), a kind the daemon writes for a tool (`app-tool:<appId>/<tool>`,
 * `imported-tool:<alias>/<tool>`), or a target (`app:<appId>/…`, or an import's `<alias>/<tool>`). A tool kind is
 * read as the target it names, and the same ownership rule applies: this app's own, or an import it uses.
 * A plain word containing `/` is read as an imported target; `harness-tool:` kinds are never accepted.
 */
function keyError(appId: string, aliases: readonly string[], key: string): string | undefined {
  if (!key.includes(":") && !key.includes("/")) return undefined
  // The kinds the daemon writes for app, imported and harness tools (`app-tool:<appId>/<tool>`…) name their target.
  const parsed = parseTargetId(targetOfKind(key) ?? key)
  if (!parsed) return `"${key}" is neither a kind nor a well-formed target`
  if (parsed.space === "app") {
    return parsed.scope === appId ? undefined : `"${key}" names another app's target`
  }
  if (parsed.space === "imported") {
    return aliases.includes(parsed.scope ?? "") ? undefined : `"${key}" names an import this app does not use`
  }
  return `"${key}" is not a target this app may declare`
}

/** The parts of an app an `approvals` block is checked against: the tools it exposes and shows. */
export interface ApprovalsDeclContext {
  exposes?: { tools?: readonly { id: string }[] }
  ui?: { tools?: readonly string[] }
}

const IMPORTED_ID = /^imported:([^/]+)\//

/** The first problem of an `approvals` block, or `undefined` when it is acceptable. */
export function approvalsDeclError(
  appId: string,
  decl: AppApprovalsDecl | undefined,
  app: ApprovalsDeclContext,
): string | undefined {
  if (!decl) return undefined
  const ids = [...(app.exposes?.tools ?? []).map(t => t.id), ...(app.ui?.tools ?? [])]
  const aliases = [...new Set(ids.map(id => IMPORTED_ID.exec(id)?.[1]).filter((a): a is string => a !== undefined))]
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
export function approvalsInstallError(handle: ApprovalsDeclContext & { id?: string; approvals?: AppApprovalsDecl }): string | undefined {
  return approvalsDeclError(handle.id ?? "", handle.approvals, handle)
}
