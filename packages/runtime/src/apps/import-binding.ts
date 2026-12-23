/**
 * Binding an installed app to the imported MCP servers it uses, so the events those servers
 * emit (see `app-events.ts`) are attributed to the app. The app names its servers through the
 * `imported:<alias>/<tool>` ids of `exposes.tools[]` and `ui.tools`. Rules:
 *  - an import is bound to an app (`appId`) only when it is unowned;
 *  - one app per import: an import another app owns is never rebound, and the install result
 *    carries a warning;
 *  - the binding is cleared when the app uninstalls, or no longer references the import, and
 *    only when the import is still this app's;
 *  - only the daemon does this, from an install: `mcp_import` and `POST /mcps/imports` never
 *    take an `appId` from a caller.
 */

import type { ImportedMcpEntry, ImportedMcpsConfig } from "../mcp/imports.js"
import type { InstalledApp } from "./registry.js"

export { approvalsInstallError } from "./approval-manifest.js"

export interface ImportStore {
  load(): Promise<ImportedMcpsConfig>
  save(config: ImportedMcpsConfig): Promise<void>
  /** Run a load-modify-save one at a time with the other writers of the imports file. Absent = no lock. */
  lock?<T>(fn: () => Promise<T>): Promise<T>
}

const locked = <T>(store: ImportStore, fn: () => Promise<T>): Promise<T> => (store.lock ? store.lock(fn) : fn())

const IMPORTED_ID = /^imported:([^/]+)\//

/** The import aliases an installed app names through `imported:<alias>/<tool>` ids. */
export function appImportAliases(app: Pick<InstalledApp, "exposes" | "ui">): string[] {
  const ids = [...(app.exposes?.tools ?? []).map(t => t.id), ...(app.ui?.tools ?? [])]
  return [...new Set(ids.map(id => IMPORTED_ID.exec(id)?.[1]).filter((a): a is string => a !== undefined))]
}

export interface BindResult {
  config: ImportedMcpsConfig
  changed: boolean
  /** Aliases now bound to the app. */
  bound: string[]
  warnings: string[]
}

/** Bind `appId` to the imports named by `aliases` and drop its binding on any import it no longer names. */
export function bindAppImports(config: ImportedMcpsConfig, appId: string, aliases: readonly string[]): BindResult {
  const wanted = new Set<string>()
  const warnings: string[] = []
  let changed = false
  const imports: ImportedMcpEntry[] = config.imports.map(e => ({ ...e }))
  for (const alias of aliases) {
    const entry = imports.find(e => e.alias === alias || e.id === alias)
    if (!entry) {
      warnings.push(`app "${appId}" names the import "${alias}", which is not imported - its events cannot be attributed.`)
      continue
    }
    if (entry.appId !== undefined && entry.appId !== appId) {
      warnings.push(`import "${entry.alias}" already belongs to app "${entry.appId}"; not rebound to "${appId}".`)
      continue
    }
    wanted.add(entry.id)
    if (entry.appId === undefined) {
      entry.appId = appId
      changed = true
    }
  }
  for (const entry of imports) {
    if (entry.appId === appId && !wanted.has(entry.id)) {
      delete entry.appId
      changed = true
    }
  }
  return {
    config: changed ? { ...config, imports } : config,
    changed,
    bound: imports.filter(e => e.appId === appId).map(e => e.alias),
    warnings,
  }
}

/** Clear every binding that is still this app's (uninstall). */
export function releaseAppImports(config: ImportedMcpsConfig, appId: string): { config: ImportedMcpsConfig; changed: boolean } {
  return bindAppImports(config, appId, [])
}

/** Bind an installed app's imports through the store; the warnings go in the install result. */
export async function applyAppImportBinding(
  store: ImportStore,
  app: Pick<InstalledApp, "appId" | "exposes" | "ui">,
): Promise<{ bound: string[]; warnings: string[] }> {
  return locked(store, async () => {
    const result = bindAppImports(await store.load(), app.appId, appImportAliases(app))
    if (result.changed) await store.save(result.config)
    return { bound: result.bound, warnings: result.warnings }
  })
}

export async function releaseAppImportBinding(store: ImportStore, appId: string): Promise<void> {
  await locked(store, async () => {
    const result = releaseAppImports(await store.load(), appId)
    if (result.changed) await store.save(result.config)
  })
}
