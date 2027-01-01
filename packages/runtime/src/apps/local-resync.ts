/**
 * Re-sync of a local `{dir}` app install with the APP.md in its own dir.
 *
 * A merged change, a pull or an edit rewrites the manifest in place, while the
 * record (`ui.tools`, `requires`, agent and workflow refs) stays a copy of the
 * manifest as it was at install time. `app_resync` and the startup pass here
 * re-install such an app from the same dir (its data dir is kept).
 *
 * The installer is injected, so this module never imports `tools.ts` at run
 * time.
 */
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import type { AppRegistry, InstalledApp } from "./registry.js"
import type { PerformInstallOptions, performInstall } from "./tools.js"
import { ownerOpensNote } from "./install/owner-opens.js"
import { whatsNewInUpdate } from "./install/tool-result.js"

type InstallResult = Awaited<ReturnType<typeof performInstall>>
export type LocalInstaller = (dir: string, opts: PerformInstallOptions) => Promise<InstallResult>
export type ImportBinder = (record: InstalledApp) => Promise<{ bound: string[]; warnings: string[] } | undefined>

const manifestPath = (dir: string): string => join(dir, ".agentproto", "APP.md")

/** The mtime of a dir's APP.md, or undefined when it cannot be read. */
export async function appManifestMtime(dir: string): Promise<number | undefined> {
  try {
    return (await stat(manifestPath(dir))).mtimeMs
  } catch {
    return undefined
  }
}

/** What a cheap peek (frontmatter only) of a local dir's APP.md says: the
 *  declared `id`, and whether `ui.build` is declared. Undefined when the
 *  manifest cannot be read. */
async function peekManifest(dir: string): Promise<{ id?: string; hasUiBuild: boolean } | undefined> {
  try {
    const fm = readFrontMatter(await readFile(manifestPath(dir), "utf8")).data as { id?: unknown; ui?: { build?: unknown } }
    return {
      ...(typeof fm.id === "string" ? { id: fm.id } : {}),
      hasUiBuild: typeof fm.ui === "object" && fm.ui !== null && fm.ui.build !== undefined,
    }
  } catch {
    return undefined
  }
}

/** Is `app` a local install whose APP.md is not the one its record was written
 *  from? The record carries the manifest mtime it was installed from
 *  (`manifestMtimeMs`), so unrelated record writes (data initialisation,
 *  relocation) never hide an edit, and a future mtime settles after one pass.
 *  A record from before the stamp falls back to comparing with `updatedAt`. */
export async function isStaleLocalInstall(app: InstalledApp): Promise<boolean> {
  if (app.source !== undefined && app.source.kind !== "local") return false
  const mtime = await appManifestMtime(app.dir)
  if (mtime === undefined) return false
  if (app.manifestMtimeMs !== undefined) return mtime !== app.manifestMtimeMs
  const recordedAt = Date.parse(app.updatedAt)
  return Number.isFinite(recordedAt) && mtime > recordedAt
}

/** Canonical JSON of a record minus its timestamps, to tell whether a
 *  re-install changed anything. */
export function recordFingerprint(app: InstalledApp): string {
  const sortKeys = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sortKeys)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map(k => [k, sortKeys((v as Record<string, unknown>)[k])]),
          )
        : v
  const { updatedAt: _u, installedAt: _i, manifestMtimeMs: _m, ...rest } = app
  return JSON.stringify(sortKeys(rest))
}

/**
 * Re-install, from the same dir, every local install whose APP.md is not the
 * one its record was written from, so the record follows the manifest without
 * a manual `app_install`. The injected installer reconciles services when
 * `ensureServices` is provided. Fail-closed: a manifest that no longer loads
 * (caught mid-edit), that now declares a different `appId`, or that declares
 * a `ui.build` (the daemon runs no build command on its own at startup:
 * `app_resync` does) leaves the previous record exactly as it was, with a
 * log line. Returns the app ids re-synced.
 */
export async function resyncStaleLocalApps(
  appRegistry: AppRegistry,
  install: LocalInstaller,
  bindImports?: ImportBinder,
  opts: {
    workspacesConfigPath?: string
    ensureServices?: PerformInstallOptions["ensureServices"]
    onAppsChanged?: (() => void) | undefined
  } = {},
): Promise<string[]> {
  const resynced: string[] = []
  for (const app of appRegistry.listApps()) {
    if (!(await isStaleLocalInstall(app))) continue
    const peek = await peekManifest(app.dir)
    if (peek?.id !== app.appId) {
      console.warn(
        `[app-registry] "${app.appId}": APP.md in ${app.dir} changed but declares ${peek?.id === undefined ? "no readable id" : `"${peek.id}"`}; record left as is`,
      )
      continue
    }
    if (peek.hasUiBuild) {
      console.warn(`[app-registry] "${app.appId}": APP.md changed and declares ui.build; run app_resync to rebuild and re-sync it`)
      continue
    }
    const result = await install(app.dir, {
      skipDaemonChecks: true,
      allowUiBuild: false,
      ...(app.source !== undefined ? { source: app.source } : {}),
      ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
      ...(opts.ensureServices !== undefined ? { ensureServices: opts.ensureServices } : {}),
    }).catch(err => ({ ok: false as const, error: err instanceof Error ? err.message : String(err) }))
    if (result.ok) {
      await bindImports?.(result.record).catch(() => undefined)
      resynced.push(app.appId)
      console.warn(`[app-registry] re-synced "${app.appId}" from ${app.dir} (APP.md changed since its record)`)
      if (result.linkRouteAdded) console.warn(`[app-registry] "${app.appId}" now declares ui.linkRoute: telegram-allowed.`)
    } else {
      console.warn(`[app-registry] "${app.appId}": APP.md changed but did not re-install; record left as is: ${result.error}`)
    }
  }
  if (resynced.length > 0) opts.onAppsChanged?.()
  return resynced
}

/** `app_resync` for a local install: re-read the app's own dir. Never throws. */
export async function resyncLocalApp(
  app: InstalledApp,
  install: LocalInstaller,
  bindImports: ImportBinder,
  opts: { workspacesConfigPath?: string; ensureServices?: PerformInstallOptions["ensureServices"] } = {},
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; error: string }> {
  if ((await appManifestMtime(app.dir)) === undefined) {
    return { ok: false, error: `app_resync: app "${app.appId}" was installed from "${app.dir}", which is gone.` }
  }
  const peek = await peekManifest(app.dir)
  if (peek?.id !== app.appId) {
    return {
      ok: false,
      error: `app_resync: the APP.md in "${app.dir}" declares ${peek?.id === undefined ? "no readable id" : `"${peek.id}"`}, not "${app.appId}" — use app_install.`,
    }
  }
  try {
    const before = recordFingerprint(app)
    const result = await install(app.dir, {
      ...(app.source !== undefined ? { source: app.source } : {}),
      ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
      ...(opts.ensureServices !== undefined ? { ensureServices: opts.ensureServices } : {}),
    })
    if (!result.ok) return { ok: false, error: `app_resync: ${result.error}` }
    const importBinding = await bindImports(result.record)
    const ownerOpens = ownerOpensNote(app, result.record)
    // An update that opens one more tool to the owner says so, here and in the answer (the startup pass has no one to answer to).
    if (ownerOpens.ownerOpensAdded !== undefined) console.warn(`app_resync: ${app.appId}: this update opens more tools to the owner from a messaging client (ui.remote.open): ${ownerOpens.ownerOpensAdded.join(", ")}.`)
    const changed = recordFingerprint(result.record) !== before
    const whatsNew = changed ? whatsNewInUpdate(app, result.record) : []
    return {
      ok: true,
      payload: {
        appId: result.record.appId,
        changed,
        dir: app.dir,
        ...(result.record.version !== undefined ? { version: result.record.version } : {}),
        ...(result.services !== undefined ? { services: result.services } : {}),
        ...(result.unmetRequires !== undefined ? { unmetRequires: result.unmetRequires } : {}),
        ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
        ...(importBinding && importBinding.warnings.length > 0 ? { importBinding } : {}),
        ...ownerOpens,
        ...(result.linkRouteAdded !== undefined ? { linkRouteAdded: result.linkRouteAdded } : {}),
        ...(whatsNew.length > 0 ? { whatsNew } : {}),
      },
    }
  } catch (err) {
    return { ok: false, error: `app_resync: ${err instanceof Error ? err.message : String(err)}` }
  }
}
