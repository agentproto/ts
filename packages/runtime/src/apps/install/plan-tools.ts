import { readFile } from "node:fs/promises"
import { join } from "node:path"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { z } from "zod"
import { parseRequiredApps } from "@agentproto/app"
import type { AppCatalogDependency, AppCatalogFile } from "../catalog.js"
import type { AppRegistry } from "../registry.js"
import { errorResult, textResult } from "./tool-result.js"
import type { RemoteCatalogEntryRef } from "./catalog-entries.js"
import { computeInstallPlan, type LocalRequirements, type PlanProblem } from "./dependency-plan.js"
import { runInstallPreflight, type InstallPreflightCheck } from "./preflight.js"

export interface InstallPlanToolsDeps {
  readonly appRegistry: AppRegistry
  readonly loadRemoteCatalogEntries: (
    refresh: boolean,
    fileSources: AppCatalogFile["sources"],
  ) => Promise<{ remoteEntries: RemoteCatalogEntryRef[]; warnings: string[] }>
  readonly loadLocalCatalog: () => Promise<AppCatalogFile>
  /** Checks run on the whole list before anything is installed. Empty by default. */
  readonly preflightChecks: readonly InstallPreflightCheck[]
}

/**
 * The id, name, version and `requires.apps` of an app directory's APP.md. Undefined when it cannot be read;
 * `{ problem }` when it can but its `requires` is one the manifest loader would refuse (the plan then says so,
 * instead of leaving the dependency out). Only YAML front matter is read. Of `requires`, only the app
 * requirements are read (see `parseRequiredApps`): its other fields are ignored here and still checked by the
 * manifest loader at install.
 */
export async function readLocalRequirements(dir: string): Promise<LocalRequirements | { problem: string } | undefined> {
  try {
    const text = await readFile(join(dir, ".agentproto", "APP.md"), "utf8")
    const data = readFrontMatter(text).data as Record<string, unknown>
    const id = typeof data.id === "string" && data.id.trim() !== "" ? data.id.trim() : typeof data.slug === "string" ? data.slug.trim() : ""
    if (id === "") return undefined
    let dependencies: AppCatalogDependency[]
    try {
      dependencies = parseRequiredApps(data.requires).map(e => ({
        id: e.id,
        ...(e.version !== undefined ? { version: e.version } : {}),
        ...(e.optional === true ? { optional: true } : {}),
      }))
    } catch (err) {
      return { problem: err instanceof Error ? err.message : String(err) }
    }
    return {
      appId: id,
      ...(typeof data.name === "string" ? { name: data.name } : {}),
      ...(typeof data.version === "string" ? { version: data.version } : {}),
      dependencies,
    }
  } catch {
    return undefined
  }
}

export function registerInstallPlanTools(server: McpServer, deps: InstallPlanToolsDeps): void {
  server.tool(
    "app_install_plan",
    "List everything installing an app would install, without installing anything: the app, the apps it requires and the apps those require, " +
      "in install order, each with its version, pinned source and the catalog it comes from. Also lists required apps that are already installed, " +
      "optional ones, and every problem that makes the plan not installable.",
    {
      appId: z.string().optional().describe("The app to install, as a catalog lists it. Give this or `dir`."),
      catalogUrl: z
        .string()
        .optional()
        .describe("With `appId`: the catalog to look in first (the entry's `catalogUrl` in `app_catalog`)."),
      dir: z.string().optional().describe("Absolute path of a local app directory to install. Give this or `appId`."),
      refresh: z.boolean().optional().describe("Bypass the 5-minute in-memory catalog cache."),
    },
    async input => {
      if ((input.appId === undefined) === (input.dir === undefined)) {
        return errorResult("app_install_plan: give exactly one of `appId` or `dir`.")
      }
      if (input.catalogUrl !== undefined && input.appId === undefined) {
        return errorResult("app_install_plan: `catalogUrl` only goes with `appId`.")
      }
      const local = await deps.loadLocalCatalog()
      const { remoteEntries, warnings } = await deps.loadRemoteCatalogEntries(input.refresh === true, local.sources)
      const plan = await computeInstallPlan({
        root:
          input.dir !== undefined
            ? { dir: input.dir }
            : { appId: input.appId as string, ...(input.catalogUrl !== undefined ? { catalogUrl: input.catalogUrl } : {}) },
        entries: remoteEntries,
        localEntries: local.apps.map(a => ({ appId: a.appId, dir: a.dir, ...(a.name !== undefined ? { name: a.name } : {}) })),
        installed: deps.appRegistry.listApps().map(a => ({ appId: a.appId, ...(a.version !== undefined ? { version: a.version } : {}) })),
        readLocalRequirements,
      })
      if (plan.steps.length > 0) {
        const refused: PlanProblem[] = (await runInstallPreflight(plan.steps, deps.preflightChecks, { phase: "plan" })).map(r => ({
          code: "refused",
          appId: r.appId,
          refusalCode: r.code,
          message: `"${r.appId}" cannot be installed: ${r.reason}`,
        }))
        if (refused.length > 0) {
          plan.problems.push(...refused)
          plan.installable = false
        }
      }
      return textResult({ ...plan, ...(warnings.length > 0 ? { warnings } : {}) })
    },
  )
}
