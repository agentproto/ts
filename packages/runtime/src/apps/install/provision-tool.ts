import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import { stageAgentApp, stageGitApp, type StagedApp } from "../remote-install.js"
import type { AppRegistry, InstalledApp } from "../registry.js"
import type { AppCatalogEntry } from "../catalog.js"
import type { PerformInstallOptions, performInstall as PerformInstall, resolveInstallDataDir as ResolveInstallDataDir } from "../tools.js"
import { manifestIdentityOf } from "../isolated/reach.js"
import { provisionApp, type ProvisionCatalogOffer, type ProvisionCheck } from "./provision.js"
import { errorResult, textResult } from "./tool-result.js"
import type { ImportedToolLookup } from "./ui-tool-check.js"

/** What the provision tool reads from the registration closure of `registerAppTools`. */
export interface AppProvisionToolContext {
  readonly appRegistry: AppRegistry
  readonly appsDir: string
  readonly listRegisteredToolIds: () => Promise<string[]>
  readonly resolveAgentAdapter: AgentAdapterResolver | undefined
  readonly ensureServices: NonNullable<PerformInstallOptions["ensureServices"]>
  readonly importedTools: ImportedToolLookup | undefined
  readonly bindImportsAfterInstall: (record: InstalledApp) => Promise<{ bound: string[]; warnings: string[] } | undefined>
  readonly workspacesConfigPath: string | undefined
  readonly onAppsChanged: (() => void) | undefined
  readonly performInstall: typeof PerformInstall
  readonly resolveInstallDataDir: typeof ResolveInstallDataDir
  readonly installStaged: (staged: StagedApp, dataDir?: string, allowBuild?: boolean, catalogUrl?: string) => Promise<Awaited<ReturnType<typeof PerformInstall>>>
  /** Every catalog entry, with the catalog it comes from. One read from an old copy of its catalog is flagged `stale` and never installed from. */
  readonly catalogEntries: () => Promise<readonly ProvisionCatalogOffer[]>
  /** A check run before anything is written (a usage right, for instance). Absent: none. */
  readonly check?: ProvisionCheck
}

export function registerAppProvisionTool(server: McpServer, ctx: AppProvisionToolContext): void {
  const { appRegistry } = ctx
  const stageEntry = (entry: AppCatalogEntry): Promise<StagedApp> => {
    const s = entry.source
    if (s.kind === "agentapp") return stageAgentApp({ appsDir: ctx.appsDir, url: s.url, expectedSha256: s.sha256 })
    if (s.kind === "git") {
      return stageGitApp({
        appsDir: ctx.appsDir,
        url: s.url,
        ...(s.ref !== undefined ? { ref: s.ref } : {}),
        ...(s.subdir !== undefined ? { subdir: s.subdir } : {}),
        expectedSha: s.sha,
      })
    }
    return Promise.reject(new Error(`the catalog entry for "${entry.appId}" has no remote source`))
  }

  server.tool(
    "app_provision",
    "Install or update an app on the host's own initiative (startup, a bundled command), without ever taking over an app the user installed themselves. " +
      "If the app is already installed from another folder or another source, nothing is changed and the result says `kept` with the reason. " +
      "Use `app_install` for an install the user asked for. " +
      "Give `{dir}` (an app folder) or `{appId, catalogUrl?}` (a catalog entry; with `catalogUrl`, only that catalog is read). " +
      "Returns `{appId, action, reason?, message?, refusal?, installedVersion?, installedDir?, offeredVersion?, replacedRecordPath?, warnings?, importBinding?}`: " +
      "`installedDir` is the folder the installed app runs from, `action` is `installed`, `updated`, `unchanged`, `kept` or `refused`, " +
      "`refusal` is a check's refusal as it gave it, `replacedRecordPath` is where the previous record was saved when its folder was gone, " +
      "`warnings` are the install's own, and `importBinding` says which imports were bound. " +
      "A catalog that could only be read from an old copy is never installed from: an installed app is `kept` (reason `catalog-stale`), a missing one is an error. " +
      "A build runs only when updating a git app that was installed with its build agreed (as `app_resync` does); a new install never builds. " +
      "It never moves or deletes data and never retries by itself.",
    {
      dir: z.string().optional().describe("Absolute path of an app folder."),
      appId: z.string().optional().describe("With `catalogUrl`: the catalog app to provision. With `dir`: the id the folder must declare."),
      catalogUrl: z.string().optional().describe("With `appId`: the catalog to take the entry from. Only this catalog is read; an entry it does not list is an error."),
    },
    async input => {
      const byDir = input.dir !== undefined
      if (byDir ? input.catalogUrl !== undefined : input.appId === undefined) {
        return errorResult("app_provision: give `dir`, or `appId` (with an optional `catalogUrl`).")
      }
      try {
        const outcome = await provisionApp(
          byDir ? { dir: input.dir as string, ...(input.appId !== undefined ? { appId: input.appId } : {}) } : { appId: input.appId as string, ...(input.catalogUrl !== undefined ? { catalogUrl: input.catalogUrl } : {}) },
          {
            getApp: id => appRegistry.getApp(id),
            listApps: () => appRegistry.listApps(),
            appsDir: ctx.appsDir,
            readDirIdentity: manifestIdentityOf,
            findCatalogOffers: async (appId, catalogUrl) => {
              const all = (await ctx.catalogEntries()).filter(o => o.entry.appId === appId)
              return catalogUrl === undefined ? all : all.filter(o => o.catalogUrl === catalogUrl)
            },
            checkDataLocation: async (appId, dir, previous) => {
              const r = await ctx.resolveInstallDataDir({ appId, dir, ...(previous !== undefined ? { previous } : {}) })
              return r.ok ? undefined : r.error
            },
            installFromDir: async dir => {
              const r = await ctx.performInstall(dir, appRegistry, ctx.listRegisteredToolIds, ctx.resolveAgentAdapter, {
                ...(ctx.workspacesConfigPath !== undefined ? { workspacesConfigPath: ctx.workspacesConfigPath } : {}),
                ensureServices: ctx.ensureServices,
                ...(ctx.importedTools ? { importedTools: ctx.importedTools } : {}),
              })
              return r.ok ? { ok: true, record: r.record, ...(r.warnings !== undefined ? { warnings: r.warnings } : {}) } : r
            },
            stageEntry: offer => stageEntry(offer.entry),
            installStaged: async (staged, offer) => {
              // The rule of `app_resync`: a git app keeps building only if it was installed with consent, recorded as `ui.build` on its record. A new install never builds.
              const before = appRegistry.getApp(offer.entry.appId)
              const build = before?.source?.kind === "git" && before.ui?.build !== undefined
              const r = await ctx.installStaged(staged, undefined, build, offer.catalogUrl)
              return r.ok ? { ok: true, record: r.record, ...(r.warnings !== undefined ? { warnings: r.warnings } : {}) } : r
            },
            ...(ctx.check !== undefined ? { check: ctx.check } : {}),
          },
        )
        if (!outcome.ok) return errorResult(`app_provision: ${outcome.error}`)
        const { ok, record, ...rest } = outcome
        void ok
        const result = { ...rest, ...(record !== undefined ? { installedDir: record.dir } : {}) }
        if (record !== undefined && (result.action === "installed" || result.action === "updated")) {
          const binding = await ctx.bindImportsAfterInstall(record)
          ctx.onAppsChanged?.()
          return textResult({ ...result, ...(binding !== undefined && binding.warnings.length > 0 ? { importBinding: binding } : {}) })
        }
        return textResult(result)
      } catch (err) {
        return errorResult(`app_provision: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  )
}
