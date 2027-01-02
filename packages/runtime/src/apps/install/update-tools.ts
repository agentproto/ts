import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { catalogEntryReplaces, isCatalogUpdate, loadAppCatalogFile } from "../catalog.js"
import { EntitlementRefusedError, type InstallLicensing } from "../entitled/licensing.js"
import type { resyncLocalApp } from "../local-resync.js"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { remoteGitSha, stageAgentApp, stageGitApp, type StagedApp } from "../remote-install.js"
import type { registerAppInstallTool } from "./app-install-tool.js"
import type { createRemoteCatalogEntryLoader, RemoteCatalogEntryRef } from "./catalog-entries.js"
import { stageCatalogEntry } from "./stage-entry.js"
import { errorResult, insteadOfPayload, textResult, whatsNewInUpdate } from "./tool-result.js"
import { ownerOpensNote } from "./owner-opens.js"

/** What the update tools read from the registration closure of `registerAppTools`. */
export interface AppUpdateToolsContext {
  readonly appRegistry: AppRegistry
  readonly appsDir: string
  readonly licensing: InstallLicensing
  readonly loadRemoteCatalogEntries: ReturnType<typeof createRemoteCatalogEntryLoader>
  readonly installStaged: ReturnType<typeof registerAppInstallTool>["installStaged"]
  readonly bindImportsAfterInstall: (record: InstalledApp) => Promise<{ bound: string[]; warnings: string[] } | undefined>
  /** Re-install an app from its own local `dir`. */
  readonly resyncLocal: (app: InstalledApp) => ReturnType<typeof resyncLocalApp>
  readonly catalogPath: string | undefined
  readonly onAppsChanged: (() => void) | undefined
}

/** The installed version, read where `isCatalogUpdate` reads it. */
const installedVersion = (app: InstalledApp): { version?: string } => {
  const version = app.source?.kind === "agentapp" ? app.source.version : app.version
  return version !== undefined ? { version } : {}
}

/** `app_resync` and `app_updates`. */
export function registerAppUpdateTools(server: McpServer, ctx: AppUpdateToolsContext): void {
  const { appRegistry, appsDir, licensing, loadRemoteCatalogEntries, installStaged, bindImportsAfterInstall } = ctx

  server.tool(
    "app_resync",
    "An app installed from a catalog (`source.catalogId`) follows that catalog's current entry: a newer release (different digest/commit, version not lower) is staged from the entry's own URL and verified against its digest. " +
      "Re-check an app installed from git or a `.agentapp` against its source and reinstall it if " +
      "the source moved. Git: `git ls-remote` for the installed `ref` vs the pinned `source.sha`. " +
      "`.agentapp`: re-download and compare the bundle's verified `sha256` with the pinned one. " +
      "When the license of a paid app does not cover the new version, the latest version it covers is installed if it is newer than the installed one (`insteadOf`, `renewal: {url, licenseId}`); else the update is refused, with `renewal`, and the installed one stays. " +
      "Returns `{changed:false}` when current, `{changed:true, from, to}` after a reinstall " +
      "(data dir kept). A local `dir` app is re-installed from that same dir (the daemon also does so at " +
      "startup when its APP.md changed): `changed` says whether the record moved.",
    { appId: z.string() },
    async input => {
      const app = appRegistry.getApp(input.appId)
      if (!app) return errorResult(`app_resync: no installed app "${input.appId}".`)
      const source = app.source
      if (source === undefined || source.kind === "local") {
        const resynced = await ctx.resyncLocal(app)
        if (!resynced.ok) return errorResult(resynced.error)
        ctx.onAppsChanged?.()
        return textResult(resynced.payload)
      }
      try {
        // Catalog-tracked apps follow their catalog's entry: a versioned bundle
        // URL never changes content, so re-downloading the pinned URL alone
        // would never see a new release.
        const catalogRef = source.catalogId
        if (catalogRef !== undefined) {
          const { remoteEntries } = await loadRemoteCatalogEntries(true, (await loadAppCatalogFile(ctx.catalogPath)).sources)
          const tracked = remoteEntries.find(r => r.catalogUrl === catalogRef.url && r.entry.appId === catalogRef.appId)
          if (tracked !== undefined && !tracked.stale) {
            if (!isCatalogUpdate(app, tracked.entry)) {
              return textResult({ appId: input.appId, changed: false, catalogUrl: tracked.catalogUrl })
            }
            const fromPin = source.kind === "git" ? source.sha : source.sha256
            const catalogStaged = await stageCatalogEntry(tracked, { appsDir, licensing, update: installedVersion(app) })
            const updated = await installStaged(
              catalogStaged,
              undefined,
              source.kind === "git" && app.ui?.build !== undefined,
              catalogRef.url,
            )
            if (!updated.ok) return errorResult(`app_resync: ${updated.error}`)
            const importBinding = await bindImportsAfterInstall(updated.record)
            ctx.onAppsChanged?.()
            const nextPin = updated.record.source
            const whatsNew = whatsNewInUpdate(app, updated.record)
            return textResult({
              appId: updated.record.appId,
              changed: true,
              from: fromPin,
              to: nextPin?.kind === "git" ? nextPin.sha : nextPin?.kind === "agentapp" ? nextPin.sha256 : fromPin,
              catalogUrl: tracked.catalogUrl,
              ...(updated.record.version !== undefined ? { version: updated.record.version } : {}),
              ...insteadOfPayload(catalogStaged),
              ...(updated.services !== undefined ? { services: updated.services } : {}),
              ...ownerOpensNote(app, updated.record),
              ...(updated.linkRouteAdded !== undefined ? { linkRouteAdded: updated.linkRouteAdded } : {}),
              ...(importBinding && importBinding.warnings.length > 0 ? { importBinding } : {}), ...(updated.warnings !== undefined && updated.warnings.length > 0 ? { warnings: updated.warnings } : {}),
              ...(whatsNew.length > 0 ? { whatsNew } : {}),
            })
          }
          // Catalog unreachable/stale or entry gone: fall back to the pinned source below, which only a free app can download again.
          if (app.license !== undefined) return errorResult(`app_resync: "${input.appId}" is installed under a license and its catalog ${catalogRef.url} ${tracked === undefined ? "does not list it now" : "cannot be reached"}; nothing was changed.`)
        }
        let staged: StagedApp
        let from: string
        if (source.kind === "git") {
          from = source.sha
          const remote = await remoteGitSha(source.url, source.ref)
          if (remote === source.sha) return textResult({ appId: input.appId, changed: false })
          staged = await stageGitApp({
            appsDir,
            url: source.url,
            ...(source.ref !== undefined ? { ref: source.ref } : {}),
            ...(source.subdir !== undefined ? { subdir: source.subdir } : {}),
          })
        } else {
          from = source.sha256
          staged = await stageAgentApp({ appsDir, url: source.url })
          if (staged.source.kind === "agentapp" && staged.source.sha256 === source.sha256) {
            await staged.discard()
            return textResult({ appId: input.appId, changed: false })
          }
        }
        // A git app keeps building only if it was installed with consent —
        // recorded as `ui.build` surviving on the record (performInstall drops
        // it otherwise). A bundle never builds.
        const result = await installStaged(
          staged,
          undefined,
          source.kind === "git" && app.ui?.build !== undefined,
          source.catalogId?.url,
        )
        if (!result.ok) return errorResult(`app_resync: ${result.error}`)
        const importBinding = await bindImportsAfterInstall(result.record)
        ctx.onAppsChanged?.()
        const next = result.record.source
        const to = next?.kind === "git" ? next.sha : next?.kind === "agentapp" ? next.sha256 : from
        const whatsNew = whatsNewInUpdate(app, result.record)
        return textResult({
          appId: result.record.appId,
          changed: true,
          from,
          to,
          ...(result.services !== undefined ? { services: result.services } : {}),
          ...ownerOpensNote(app, result.record),
          ...(result.linkRouteAdded !== undefined ? { linkRouteAdded: result.linkRouteAdded } : {}),
          ...(importBinding && importBinding.warnings.length > 0 ? { importBinding } : {}), ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
          ...(whatsNew.length > 0 ? { whatsNew } : {}),
        })
      } catch (err) {
        if (err instanceof EntitlementRefusedError) return errorResult(`app_resync: ${err.message}`, err.refusal.code, err.details)
        return errorResult(`app_resync: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  )

  server.tool(
    "app_updates",
    "Check installed apps that came from a catalog (`app_install {catalogUrl}`, recorded as " +
      "`source.catalogId`) against that catalog's current entry, without installing anything. " +
      "Returns `{ updates: [{appId, from, to, catalogUrl, stale?, covered?}], upToDate, notListed, untracked }`: " +
      "an entry is an update when its pin (bundle sha256 / git commit) differs and its version is " +
      "not lower than the installed one; `notListed` = the catalog no longer lists the app (or is " +
      "unreachable); `untracked` = remote installs not tied to a catalog (check those with " +
      "`app_resync`). For a paid app, `covered` says whether its license covers the new version; when it does not, " +
      "`code`, `reason` and `renewal: {url, licenseId}` say why and where to renew, and `coveredVersion` names a version it does cover, newer than the installed one, which `app_resync` installs. Apply an update with `app_resync {appId}`. An app installed under an id " +
      "that a catalog entry `replaces` (a renamed app) is offered that entry as an update, " +
      "tracked or not: the update then carries `replacedBy` (the new appId, not installed yet). " +
      "Install it with `app_install` (`catalogUrl` + `appId: replacedBy`); `app_resync` cannot " +
      "move an app to a new id, and the old install's data folder is not carried over.",
    {
      appId: z.string().optional().describe("Only check this app."),
      refresh: z.boolean().optional().describe("Bypass the 5-minute in-memory catalog cache."),
    },
    async input => {
      const apps = appRegistry
        .listApps()
        .filter(a => a.source !== undefined && a.source.kind !== "local")
        .filter(a => input.appId === undefined || a.appId === input.appId)
      if (input.appId !== undefined && apps.length === 0) {
        return errorResult(`app_updates: no app "${input.appId}" installed from git or a .agentapp.`)
      }
      const tracked = apps.filter(a => a.source !== undefined && a.source.kind !== "local" && a.source.catalogId !== undefined)
      const { remoteEntries, warnings } =
        apps.length > 0
          ? await loadRemoteCatalogEntries(input.refresh === true, (await loadAppCatalogFile(ctx.catalogPath)).sources)
          : { remoteEntries: [], warnings: [] as string[] }
      // Paid apps ask their publisher: all at once, so that a slow one holds up the list once.
      const updates: Array<Promise<Record<string, unknown>>> = []
      const upToDate: string[] = []
      const notListed: string[] = []
      // A catalog entry that `replaces` this installed id (renamed app) and is
      // not installed itself: offered as the update. Same catalog first.
      const replacementFor = (appId: string, catalogUrl?: string) => {
        const candidates = remoteEntries.filter(
          r => catalogEntryReplaces(r.entry).includes(appId) && appRegistry.getApp(r.entry.appId) === undefined,
        )
        return candidates.find(r => r.catalogUrl === catalogUrl) ?? candidates[0]
      }
      const withCoverage = async (ref: RemoteCatalogEntryRef, row: Record<string, unknown>, update?: { version?: string }): Promise<Record<string, unknown>> => {
        const { entry, catalogUrl } = ref
        const version = entry.source.kind === "agentapp" ? entry.source.version : entry.version
        if (entry.entitlement === undefined) return row
        return { ...row, ...(await licensing.coverage({ appId: entry.appId, ...(version !== undefined ? { version } : {}), catalogUrl, ...(update !== undefined ? { update } : {}) })) }
      }
      const replacementUpdate = (app: InstalledApp, rep: NonNullable<ReturnType<typeof replacementFor>>): void => {
        const src = app.source
        const es = rep.entry.source
        updates.push(withCoverage(rep, {
          appId: app.appId,
          replacedBy: rep.entry.appId,
          from:
            src?.kind === "agentapp"
              ? { version: src.version, sha256: src.sha256 }
              : { ...(app.version !== undefined ? { version: app.version } : {}), ...(src?.kind === "git" ? { sha: src.sha } : {}) },
          to:
            es.kind === "agentapp"
              ? { version: es.version, sha256: es.sha256, url: es.url }
              : es.kind === "git"
                ? { ...(rep.entry.version !== undefined ? { version: rep.entry.version } : {}), sha: es.sha, url: es.url }
                : {},
          catalogUrl: rep.catalogUrl,
          ...(rep.stale ? { stale: true } : {}),
        }))
      }
      for (const app of tracked) {
        const src = app.source
        if (src === undefined || src.kind === "local" || src.catalogId === undefined) continue
        const ref = src.catalogId
        const hit = remoteEntries.find(r => r.catalogUrl === ref.url && r.entry.appId === ref.appId)
        const rep = replacementFor(app.appId, ref.url)
        // The old id still listed: the usual pin comparison. Gone from the
        // catalog but replaced: offer the replacement.
        if (hit === undefined && rep !== undefined) {
          replacementUpdate(app, rep)
          continue
        }
        if (hit === undefined) {
          notListed.push(app.appId)
          continue
        }
        if (!isCatalogUpdate(app, hit.entry)) {
          upToDate.push(app.appId)
          continue
        }
        const es = hit.entry.source
        updates.push(withCoverage(hit, {
          appId: app.appId,
          from:
            src.kind === "agentapp"
              ? { version: src.version, sha256: src.sha256 }
              : { ...(app.version !== undefined ? { version: app.version } : {}), sha: src.sha },
          to:
            es.kind === "agentapp"
              ? { version: es.version, sha256: es.sha256, url: es.url }
              : es.kind === "git"
                ? { ...(hit.entry.version !== undefined ? { version: hit.entry.version } : {}), sha: es.sha, url: es.url }
                : {},
          catalogUrl: hit.catalogUrl,
          ...(hit.stale ? { stale: true } : {}),
          // An old copy of the catalog installs nothing: no use asking for a covered version.
        }, hit.stale ? undefined : installedVersion(app)))
      }
      const untracked: string[] = []
      for (const a of apps) {
        if (tracked.includes(a)) continue
        const rep = replacementFor(a.appId)
        if (rep !== undefined) {
          replacementUpdate(a, rep)
        } else untracked.push(a.appId)
      }
      const result = textResult({ updates: await Promise.all(updates), upToDate, notListed, untracked }) as {
        content: { type: "text"; text: string }[]
      }
      if (warnings.length > 0) result.content.push({ type: "text", text: JSON.stringify({ warnings }) })
      return result
    },
  )
}
