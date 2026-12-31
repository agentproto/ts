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
import { applyInstallPlan, type ApplyInstallPlanDeps } from "./plan-apply.js"
import { createPlanStore } from "./plan-store.js"
import { computeInstallPlan, type InstallPlan, type LocalRequirements, type PlanProblem } from "./dependency-plan.js"
import { runInstallPreflight } from "./preflight.js"
import { linkRouteNote, ownerOpensOfFrontMatter } from "./owner-opens.js"
import { secretRefusal } from "../../access/protected-files.js"

export interface InstallPlanToolsDeps extends Omit<ApplyInstallPlanDeps, "readLocalRequirements"> {
  readonly appRegistry: AppRegistry
  readonly loadRemoteCatalogEntries: (
    refresh: boolean,
    fileSources: AppCatalogFile["sources"],
  ) => Promise<{ remoteEntries: RemoteCatalogEntryRef[]; warnings: string[] }>
  readonly loadLocalCatalog: () => Promise<AppCatalogFile>
}

/** A `moduleOf[].app` is a hard dependency even when `requires.apps` lists it as optional: the module needs the host. */
function withModuleHosts(dependencies: AppCatalogDependency[], moduleOf: unknown): AppCatalogDependency[] {
  if (!Array.isArray(moduleOf)) return dependencies
  const hosts = new Set<string>()
  for (const b of moduleOf) {
    const app = (b as { app?: unknown } | null)?.app
    if (typeof app === "string" && app.trim() !== "") hosts.add(app)
  }
  const out = dependencies.map(({ optional: _optional, ...rest }) => (hosts.has(rest.id) ? rest : { ...rest, ...(_optional === true ? { optional: true as const } : {}) }))
  for (const host of hosts) if (!out.some(d => d.id === host)) out.push({ id: host })
  return out
}

/**
 * The id, name, version and `requires.apps` of an app directory's APP.md. Undefined when it cannot be read;
 * `{ problem }` when it can but its `requires` is one the manifest loader would refuse (the plan then says so,
 * instead of leaving the dependency out). Only YAML front matter is read. Of `requires`, only the app
 * requirements are read (see `parseRequiredApps`): its other fields are ignored here and still checked by the
 * manifest loader at install.
 */
export async function readLocalRequirements(dir: string, registry?: AppRegistry): Promise<LocalRequirements | { problem: string } | undefined> {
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
    dependencies = withModuleHosts(dependencies, data.moduleOf)
    const ownerOpens = ownerOpensOfFrontMatter(data)
    const ui = data.ui
    const route = ui !== null && typeof ui === "object" && "linkRoute" in ui ? ui.linkRoute : undefined
    return {
      appId: id,
      ...(typeof data.name === "string" ? { name: data.name } : {}),
      ...(typeof data.version === "string" ? { version: data.version } : {}),
      ...(ownerOpens.length > 0 ? { ownerOpens } : {}),
      ...(registry ? await linkRouteNote(registry.getApp(id)?.ui?.linkRoute, route) : {}),
      dependencies,
    }
  } catch {
    return undefined
  }
}

/**
 * Plans waiting for their agreement and the one-at-a-time lock, per registry.
 * The tools are registered again for every request to the daemon, so what must
 * outlive a request (the token `app_install_plan` hands out, the lock) cannot
 * live in the registration: it is kept here, as the install confirmations are.
 */
const planStates = new WeakMap<AppRegistry, { plans: ReturnType<typeof createPlanStore<InstallPlan>>; running: boolean }>()

function planStateOf(registry: AppRegistry): { plans: ReturnType<typeof createPlanStore<InstallPlan>>; running: boolean } {
  let state = planStates.get(registry)
  if (state === undefined) {
    state = { plans: createPlanStore<InstallPlan>(), running: false }
    planStates.set(registry, state)
  }
  return state
}

/** Holds a plan under a token, as `app_install_plan` does (the plan tools' own tests use it). */
export function holdInstallPlan(registry: AppRegistry, plan: InstallPlan): string {
  return planStateOf(registry).plans.issue(plan)
}

/** What a held plan will install: the app asked for and each step's app, version and source. Nothing is used up. */
export function installPlanSummary(registry: AppRegistry, token: unknown): { root: string; steps: { appId: string; version?: string; source: unknown; ownerOpens?: readonly string[] }[] } | undefined {
  if (typeof token !== "string") return undefined
  const plan = planStateOf(registry).plans.peek(token)
  if (plan === undefined) return undefined
  return { root: plan.root, steps: plan.steps.map(step => ({ appId: step.appId, ...(step.version !== undefined ? { version: step.version } : {}), source: step.source, ...(step.ownerOpens !== undefined ? { ownerOpens: step.ownerOpens } : {}) })) }
}

export function registerInstallPlanTools(server: McpServer, deps: InstallPlanToolsDeps): void {
  const state = planStateOf(deps.appRegistry)
  const { plans } = state
  server.tool(
    "app_install_plan",
    "List everything installing an app would install, without installing anything: the app, the apps it requires and the apps those require, " +
      "in install order, each with its version, pinned source and the catalog it comes from. Also lists required apps that are already installed, " +
      "optional ones, and every problem that makes the plan not installable. When the plan is installable the result carries a single-use `planToken`, " +
      "valid for 5 minutes, for `app_install_plan_apply`.",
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
      const secret = input.dir !== undefined ? secretRefusal(input.dir) : undefined
      if (secret !== undefined) return errorResult(`app_install_plan: ${secret}`)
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
        readLocalRequirements: dir => readLocalRequirements(dir, deps.appRegistry),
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
      const planToken = plan.installable ? plans.issue(plan) : undefined
      return textResult({ ...plan, ...(warnings.length > 0 ? { warnings } : {}), ...(planToken !== undefined ? { planToken } : {}) })
    },
  )

  server.tool(
    "app_install_plan_apply",
    "Install exactly the plan a previous `app_install_plan` call returned. Steps run in order. If one step fails, every app this call installed is removed again " +
      "and the error names the failing step; apps that were installed before the call are never touched.",
    {
      planToken: z.string().describe("The `planToken` of an installable `app_install_plan` result. Single use, valid for 5 minutes."),
      allowBuild: z
        .boolean()
        .optional()
        .describe("Allow the requested app (never a dependency) to run its `ui.build` command when it comes from git. Default false."),
    },
    async input => {
      if (state.running) return errorResult("app_install_plan_apply: another install is running.")
      const plan = plans.consume(input.planToken)
      if (plan === undefined) return errorResult("app_install_plan_apply: unknown or expired plan token; call app_install_plan again.")
      state.running = true
      try {
        const result = await applyInstallPlan({ ...deps, readLocalRequirements }, plan, input.allowBuild === true ? { allowBuild: true } : {})
        if (result.ok) return textResult({ installed: result.installed, skipped: result.skipped, ...(result.setAside !== undefined ? { setAside: result.setAside } : {}) })
        const { ok: _ok, error, code, ...rest } = result
        return { content: [{ type: "text" as const, text: JSON.stringify({ error, errorCode: code, ...rest }) }], isError: true as const }
      } finally {
        state.running = false
      }
    },
  )
}
