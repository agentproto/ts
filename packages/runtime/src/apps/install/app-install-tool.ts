import { isAbsolute, join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import type { AgentAdapterResolver } from "../../http/http-adapter-types.js"
import type { AppCatalogEntry } from "../catalog.js"
import {
  announcedPackage,
  APP_INSTALL_EXCLUSIVE_ERROR,
  appInstallInputSchema,
  DownloadRefusedError,
  isAgentappUrl,
  stageAgentApp,
  stageGitApp,
  swapInStaged,
  type StagedApp,
} from "../remote-install.js"
import type { AppRegistry, InstalledApp } from "../registry.js"
import type { PerformInstallOptions, performInstall as PerformInstall, installPayload as InstallPayload } from "../tools.js"
import { isCopyableAppId, licenseAddAdvice } from "../entitled/copyable-command.js"
import { EntitlementRefusedError, readEntitlementFile, type InstallLicensing } from "../entitled/licensing.js"
import { errorResult, textResult } from "./tool-result.js"
import type { ImportedToolLookup } from "./ui-tool-check.js"

/** What the install tool reads from the registration closure of `registerAppTools`. */
export interface AppInstallToolContext {
  readonly appRegistry: AppRegistry
  readonly appsDir: string
  readonly listRegisteredToolIds: () => Promise<string[]>
  readonly resolveAgentAdapter: AgentAdapterResolver | undefined
  readonly ensureServices: NonNullable<PerformInstallOptions["ensureServices"]>
  readonly importedTools: ImportedToolLookup | undefined
  readonly bindImportsAfterInstall: (
    record: InstalledApp,
  ) => Promise<{ bound: string[]; warnings: string[] } | undefined>
  readonly workspacesConfigPath: string | undefined
  readonly onAppsChanged: (() => void) | undefined
  readonly performInstall: typeof PerformInstall
  readonly installPayload: typeof InstallPayload
  /** The entries of one configured catalog, empty when it is not one. */
  readonly catalogEntries: (catalogUrl: string) => Promise<readonly AppCatalogEntry[]>
  readonly licensing: InstallLicensing
}

export function registerAppInstallTool(
  server: McpServer,
  ctx: AppInstallToolContext,
): {
  installStaged: (
    staged: StagedApp,
    dataDir?: string,
    allowBuild?: boolean,
    catalogUrl?: string,
  ) => Promise<Awaited<ReturnType<typeof PerformInstall>>>
  stageFromUrl: (input: { url: string; ref?: string; subdir?: string; sha?: string; sha256?: string; catalogUrl?: string }) => Promise<StagedApp>
  /** `app_install {dir}` without the tool around it. */
  installDir: (dir: string) => Promise<Awaited<ReturnType<typeof PerformInstall>>>
} {
  const { appRegistry, appsDir, listRegisteredToolIds, resolveAgentAdapter, ensureServices, importedTools, bindImportsAfterInstall, performInstall, installPayload } = ctx
  const opts = { workspacesConfigPath: ctx.workspacesConfigPath, onAppsChanged: ctx.onAppsChanged }

  /** Swap a staged remote tree in at `<appsDir>/<slug>` and run the normal
   *  `performInstall` on it; a failed install puts the previous tree back. */
  const installStaged = async (
    staged: StagedApp,
    dataDir?: string,
    allowBuild?: boolean,
    catalogUrl?: string,
  ): Promise<Awaited<ReturnType<typeof performInstall>>> => {
    const target = join(appsDir, staged.slug)
    const appDir = staged.subdir === "" ? target : join(target, staged.subdir)
    const previousDataDir = appRegistry.listApps().find(a => a.dir === appDir)?.dataDir
    let swap: Awaited<ReturnType<typeof swapInStaged>>
    try {
      swap = await swapInStaged({
        tmpDir: staged.tmpDir,
        target,
        ...(previousDataDir !== undefined ? { previousDataDir } : {}),
      })
    } catch (err) {
      await staged.discard()
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    let result: Awaited<ReturnType<typeof performInstall>>
    try {
      result = await performInstall(appDir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
        ...(dataDir !== undefined ? { dataDir } : {}),
        ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
        source: staged.source,
        ...(staged.license !== undefined ? { license: staged.license } : {}),
        // Only a git source may build, and only with explicit consent.
        allowUiBuild: staged.source.kind === "git" && allowBuild === true,
        ...(catalogUrl !== undefined ? { catalogUrl } : {}),
        ensureServices, ...(importedTools ? { importedTools } : {}),
      })
    } catch (err) {
      await swap.rollback()
      throw err
    }
    if (!result.ok) {
      await swap.rollback()
      return result
    }
    await swap.commit()
    return result
  }

  const stageFromUrl = async (input: { url: string; ref?: string; subdir?: string; sha?: string; sha256?: string; catalogUrl?: string }): Promise<StagedApp> => {
    if (!isAgentappUrl(input.url)) {
      return stageGitApp({
        appsDir,
        url: input.url,
        ...(input.ref !== undefined ? { ref: input.ref } : {}),
        ...(input.subdir !== undefined ? { subdir: input.subdir } : {}),
        ...(input.sha !== undefined ? { expectedSha: input.sha } : {}),
      })
    }
    const entries = input.catalogUrl !== undefined ? await ctx.catalogEntries(input.catalogUrl) : []
    const announced = announcedPackage(entries, input)
    if (announced !== undefined && input.catalogUrl !== undefined && entries.some(e => e.appId === announced.appId && e.entitlement !== undefined)) {
      return ctx.licensing.stage({ appsDir, appId: announced.appId, version: announced.version, catalogUrl: input.catalogUrl })
    }
    return stageAgentApp({
      appsDir,
      url: input.url,
      ...(input.sha256 !== undefined ? { expectedSha256: input.sha256 } : {}),
      ...(announced !== undefined ? { announced } : {}),
    })
  }

  const installDir = (dir: string): Promise<Awaited<ReturnType<typeof performInstall>>> =>
    performInstall(dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
      ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
      ensureServices, ...(importedTools ? { importedTools } : {}),
    })

  /** Record the entitlement of `licenseFile` for the app the catalog lists. A
   *  publisher that is not confirmed yet is never confirmed from here: whoever
   *  calls a tool may be an agent, and the user has to see what is trusted. */
  const recordLicense = async (input: { url: string; sha256?: string; catalogUrl?: string }, licenseFile: string): Promise<void> => {
    if (input.catalogUrl === undefined || input.sha256 === undefined) {
      throw new Error("`licenseFile` goes with the `url`, `sha256` and `catalogUrl` of a catalog entry")
    }
    if (!isAbsolute(licenseFile)) throw new Error("`licenseFile` must be the absolute path of a file")
    const announced = announcedPackage(await ctx.licensing.entries(input.catalogUrl), input)
    if (announced === undefined) throw new Error("the catalog does not list this package")
    if (!isCopyableAppId(announced.appId)) throw new Error("the catalog lists this package under an id that is not of the form @scope/name")
    const accepted = await ctx.licensing.accept({ token: await readEntitlementFile(licenseFile), appId: announced.appId, catalogUrl: input.catalogUrl })
    if (accepted.ok) return
    const { refusal, confirm } = accepted
    if (confirm === undefined) throw new EntitlementRefusedError(refusal)
    throw new EntitlementRefusedError({
      ...refusal,
      reason:
        `${confirm.why === "first-contact" ? "this publisher is new on this machine" : "this publisher's keys changed"}, and only the user can confirm it. ` +
        licenseAddAdvice(announced.appId, confirm.catalogUrl),
    })
  }

  server.tool(
    "app_install",
    "Install an @agentproto/app app. Exactly one source: `{dir}` — an emitted app " +
      "directory on disk (`<dir>/.agentproto/APP.md`, see `defineApp().emit(dir)`); " +
      "`{url, ref?, subdir?}` — a git repo (shallow-cloned into `<daemon state dir>/apps/<slug>`, " +
      "the installed commit pinned in `source.sha`); `{url}` ending in `.agentapp` — a packed " +
      "bundle fetched over https/file (digest-verified, pinned in `source.sha256`); `{file}` — a " +
      "local `.agentapp` path. " +
      "Integrity: pass the expected `sha` (git commit) or `sha256` (bundle digest, as in a catalog entry) " +
      "and any mismatch is refused before anything is installed. A remote app's `ui.build` command is NOT " +
      "run unless `allowBuild: true` (git only; a `.agentapp` never builds) — without it the UI bundle must " +
      "already be in the source. " +
      "Remote installs are kept current with `app_resync`. A `requires.apps[].tools` name the installed " +
      "provider does not expose refuses the install; a provider that is missing or unmet does not, and is " +
      "reported in `unmetRequires` (reason not-installed, version-mismatch or tool-not-exposed). An `optional: true` entry never refuses. Validates every " +
      "WORKFLOW.md `tool` step's id against the daemon's dispatchable tools (missing " +
      "ids are reported ALL at once, instead of failing one at a time at " +
      "STEP-DISPATCH time). Agent-" +
      "declared tool refs (workspace tools like `read_file`) are the adapter's own " +
      "business and are never validated here — see `unvalidatedAgentTools` on the " +
      "result. Re-installing the same appId upserts (and keeps its existing " +
      "`dataDir` unless a new one is passed); a failed remote re-install leaves the " +
      "previous install untouched.",
    {
      dir: z.string().optional().describe("Absolute path to the app's directory (local install)."),
      url: z
        .string()
        .optional()
        .describe("Git URL (https://…, git@…, file://…) or a .agentapp URL (https://…/x.agentapp, file:///…/x.agentapp)."),
      ref: z.string().optional().describe("Git branch or tag to install (with a git `url`). Default: the remote HEAD."),
      subdir: z.string().optional().describe("Path of the app inside the git repo (with a git `url`). Default: the repo root."),
      file: z.string().optional().describe("Absolute path to a local .agentapp bundle."),
      sha: z.string().optional().describe("Expected git commit (full sha) for a git `url`. Install is refused on mismatch."),
      sha256: z
        .string()
        .optional()
        .describe("Expected `.agentapp` digest (manifest sha256, as in a catalog entry) for a bundle `url`/`file`. Refused on mismatch."),
      allowBuild: z
        .boolean()
        .optional()
        .describe("Git `url` only: allow running the app's APP.md `ui.build` shell command from the cloned repo. Default false."),
      catalogUrl: z
        .string()
        .optional()
        .describe(
          "Remote installs only: URL of the catalog this install comes from (the entry's `catalogUrl` in " +
            "`app_catalog`). Recorded as `source.catalogId` so `app_updates` / `app_resync` follow that catalog's entry.",
        ),
      licenseFile: z
        .string()
        .optional()
        .describe(
          "Paid app, with the `url`, `sha256` and `catalogUrl` of its catalog entry: absolute PATH of the file that holds the " +
            "entitlement. Never pass the entitlement itself: tool arguments are kept in transcripts.",
        ),
      repoint: z
        .boolean()
        .optional()
        .describe(
          "`dir` installs only: allow re-pointing an app that is already installed from a live dir at a `dir` " +
            "inside a linked git worktree. Default false (refused: the worktree is removed with its branch).",
        ),
      dataDir: z
        .string()
        .optional()
        .describe(
          "Where the app's durable data (`app_data_*`) lives. Absolute or `~`-relative; a " +
            "relative path is taken relative to `dir`. Wins over every other source. The default " +
            "chain: the operator's `apps.dataDirs.<appId>` config key, else the previously " +
            "installed dataDir, else `<data root>/<encoded appId>` — the data root being " +
            "`apps.dataRoot`, else $AGENTPROTO_APP_DATA_ROOT, else `<daemon state dir>/app-data`.",
        ),
    },
    async rawInput => {
      const present = Object.fromEntries(Object.entries(rawInput).filter(([, v]) => v !== undefined))
      const parsed = appInstallInputSchema.safeParse(present)
      if (!parsed.success) return errorResult(`app_install: ${APP_INSTALL_EXCLUSIVE_ERROR}`)
      const input = parsed.data
      if ("dir" in input) {
        const result = await performInstall(input.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
          ...(input.dataDir !== undefined ? { dataDir: input.dataDir } : {}),
          ...(input.repoint === true ? { allowWorktreeRepoint: true } : {}),
          ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
          ensureServices, ...(importedTools ? { importedTools } : {}),
        })
        if (!result.ok) return errorResult(`app_install: ${result.error}`)
        const importBinding = await bindImportsAfterInstall(result.record)
        opts.onAppsChanged?.()
        return textResult(installPayload({ ...result, ...(importBinding ? { importBinding } : {}) }))
      }
      if ("url" in input && isAgentappUrl(input.url)) {
        if (input.ref !== undefined || input.subdir !== undefined || input.sha !== undefined) {
          return errorResult("app_install: `ref`/`subdir`/`sha` only apply to git URLs, not a .agentapp (use `sha256`).")
        }
        if (input.allowBuild !== undefined) {
          return errorResult("app_install: `allowBuild` only applies to git URLs — a .agentapp never runs ui.build.")
        }
      }
      if ("url" in input && !isAgentappUrl(input.url) && input.sha256 !== undefined) {
        return errorResult("app_install: `sha256` only applies to a .agentapp; pin a git URL with `sha`.")
      }
      let staged: StagedApp
      try {
        if ("url" in input && input.licenseFile !== undefined) await recordLicense(input, input.licenseFile)
        staged =
          "file" in input
            ? await stageAgentApp({
                appsDir,
                file: input.file,
                ...(input.sha256 !== undefined ? { expectedSha256: input.sha256 } : {}),
              })
            : await stageFromUrl(input)
      } catch (err) {
        if (err instanceof EntitlementRefusedError) return errorResult(`app_install: ${err.message}`, err.refusal.code, err.details)
        const advice = err instanceof DownloadRefusedError && err.advice === undefined ? ". If the app is paid, install it from its catalog by its id, with its license." : ""
        return errorResult(`app_install: ${err instanceof Error ? err.message : String(err)}${advice}`)
      }
      const result = await installStaged(
        staged,
        input.dataDir,
        "url" in input ? input.allowBuild : undefined,
        input.catalogUrl,
      )
      if (!result.ok) return errorResult(`app_install: ${result.error}`)
      const importBinding = await bindImportsAfterInstall(result.record)
      opts.onAppsChanged?.()
      return textResult({
        ...installPayload({ ...result, ...(importBinding ? { importBinding } : {}) }),
        ...(staged.insteadOf !== undefined
          ? { insteadOf: { version: staged.insteadOf, reason: "The license does not cover the listed version, released after its update window; the latest version it covers was installed." } }
          : {}),
      })
    },
  )

  return { installStaged, stageFromUrl, installDir }
}
