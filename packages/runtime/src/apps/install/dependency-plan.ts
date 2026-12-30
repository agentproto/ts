import { versionSatisfies } from "@agentproto/app"
import type { AppSource } from "../registry.js"
import type { AppCatalogDependency, AppCatalogEntry } from "../catalog.js"
import type { RemoteCatalogEntryRef } from "./catalog-entries.js"
import type { LinkRouteNote } from "./owner-opens.js"

/** Most apps one plan may install (the requested app included). */
export const MAX_PLAN_APPS = 32

/** One app the plan installs. `entry`, `version` and `origin` are as the catalog gave them. */
export interface PlanStep extends LinkRouteNote {
  appId: string
  name?: string
  version?: string
  source: AppSource | { kind: "dir"; dir: string }
  /** The catalog URL, `local catalog file`, or `local directory`. */
  origin: string
  /** Set when the step comes from a remote catalog. */
  catalogUrl?: string
  /** The resolved remote catalog entry, whole (`license` included). */
  entry?: AppCatalogEntry
  /** `ui.remote.open` of the app: the writes it opens to its owner from a messaging client. Shown because a TOOL.md can be wrong. Only known for a step read from a directory. */
  ownerOpens?: string[]
  requiredBy: string[]
  /** The version ranges the requesters declared. */
  ranges: { by: string; range: string }[]
}

export interface PlanInstalledDependency {
  appId: string
  version?: string
  requiredBy: string[]
}

export interface PlanOptionalDependency {
  appId: string
  requiredBy: string[]
  range?: string
  state: "installed" | "available" | "absent-from-catalog"
}

export type PlanProblemCode =
  | "not-found"
  | "unreadable"
  | "refused"
  | "cycle"
  | "installed-version-mismatch"
  | "version-conflict"
  | "version-unknown"
  | "too-large"

export interface PlanProblem {
  code: PlanProblemCode
  appId?: string
  message: string
  /** Set for `cycle`: the apps of the loop. */
  path?: string[]
  /** Set for `refused`: the code the refusing check chose. */
  refusalCode?: string
}

export interface InstallPlan {
  /** The requested app. */
  root: string
  /** Install order: dependencies first, the requested app last. */
  steps: PlanStep[]
  alreadyInstalled: PlanInstalledDependency[]
  optional: PlanOptionalDependency[]
  problems: PlanProblem[]
  installable: boolean
}

export interface PlanLocalEntry {
  appId: string
  name?: string
  dir: string
}

/** What an app directory declares: its id, version and `requires.apps`. */
export interface LocalRequirements extends LinkRouteNote {
  appId: string
  name?: string
  version?: string
  /** `ui.remote.open`. */
  ownerOpens?: readonly string[]
  dependencies: readonly AppCatalogDependency[]
}

export type PlanRoot = { appId: string; catalogUrl?: string } | { dir: string }

export interface ComputeInstallPlanInput {
  root: PlanRoot
  /** Every remote catalog entry, in precedence order. */
  entries: readonly RemoteCatalogEntryRef[]
  /** The local catalog file's entries (folders). Last resort. */
  localEntries: readonly PlanLocalEntry[]
  installed: readonly { appId: string; version?: string }[]
  readLocalRequirements: (dir: string) => Promise<LocalRequirements | { problem: string } | undefined>
}

interface Found extends LinkRouteNote {
  appId: string
  name?: string
  version?: string
  source: PlanStep["source"]
  origin: string
  catalogUrl?: string
  entry?: AppCatalogEntry
  ownerOpens?: readonly string[]
  dependencies: readonly AppCatalogDependency[]
}

function satisfies(version: string, range: string): boolean {
  try {
    return versionSatisfies(version, range)
  } catch {
    return false
  }
}

/**
 * The apps installing `root` would install, dependencies first. Pure: nothing
 * is installed or written. A dependency comes from the catalog of the
 * requested app first, then the other remote catalogs in their order, then the
 * local catalog file. Installed apps are leaves (never updated, never
 * descended into); optional ones are listed, never installed.
 */
export async function computeInstallPlan(input: ComputeInstallPlanInput): Promise<InstallPlan> {
  const installedById = new Map(input.installed.map(a => [a.appId, a]))
  const problems: PlanProblem[] = []
  const done = new Map<string, PlanStep>()
  const order: string[] = []
  const inProgress: string[] = []
  const alreadyInstalled = new Map<string, PlanInstalledDependency>()
  const optional = new Map<string, PlanOptionalDependency>()
  // Every app a requester needs, found or not: such an app is never listed as optional.
  const required = new Set<string>()
  const rootCatalogUrl = "dir" in input.root ? undefined : input.root.catalogUrl
  let tooLarge = false

  const remoteOrder = [
    ...input.entries.filter(e => rootCatalogUrl !== undefined && e.catalogUrl === rootCatalogUrl),
    ...input.entries.filter(e => rootCatalogUrl === undefined || e.catalogUrl !== rootCatalogUrl),
  ]

  async function lookup(appId: string): Promise<Found | { unreadable: string } | undefined> {
    const remote = remoteOrder.find(e => e.entry.appId === appId)
    if (remote !== undefined) {
      const { entry } = remote
      return {
        appId,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.version !== undefined ? { version: entry.version } : {}),
        source: entry.source,
        origin: remote.catalogUrl,
        catalogUrl: remote.catalogUrl,
        entry,
        dependencies: entry.dependencies ?? [],
      }
    }
    const local = input.localEntries.find(e => e.appId === appId)
    if (local === undefined) return undefined
    const found = await fromDir(local.dir, "local catalog file", local.name)
    if (!("unreadable" in found) && found.appId !== appId) {
      return { unreadable: `The local catalog lists "${appId}" at "${local.dir}", but its APP.md declares "${found.appId}".` }
    }
    return found
  }

  async function fromDir(dir: string, origin: string, name?: string): Promise<Found | { unreadable: string }> {
    const req = await input.readLocalRequirements(dir)
    if (req === undefined) return { unreadable: `Cannot read the app at "${dir}".` }
    if ("problem" in req) return { unreadable: `Cannot read the app at "${dir}": ${req.problem}` }
    const shownName = req.name ?? name
    return {
      appId: req.appId,
      ...(shownName !== undefined ? { name: shownName } : {}),
      ...(req.version !== undefined ? { version: req.version } : {}),
      source: { kind: "dir", dir },
      origin,
      ...(req.ownerOpens !== undefined && req.ownerOpens.length > 0 ? { ownerOpens: req.ownerOpens } : {}),
      ...(req.linkRouteAdded !== undefined ? { linkRouteAdded: req.linkRouteAdded } : {}),
      dependencies: req.dependencies,
    }
  }

  function addRequirer(step: PlanStep, by: string | undefined, range: string | undefined): void {
    if (by === undefined) return
    if (!step.requiredBy.includes(by)) step.requiredBy.push(by)
    if (range === undefined) return
    // The same requester asking for the same range again was already judged.
    if (step.ranges.some(r => r.by === by && r.range === range)) return
    const version = step.version
    // Only another requester whose range the version really fails is worth naming.
    const earlier = version === undefined ? undefined : step.ranges.find(r => r.by !== by && !satisfies(version, r.range))
    step.ranges.push({ by, range })
    if (step.version === undefined) {
      problems.push({
        code: "version-unknown",
        appId: step.appId,
        message: `The catalog gives no version for "${step.appId}", and "${by}" needs ${range}.`,
      })
    } else if (!satisfies(step.version, range)) {
      problems.push({
        code: "version-conflict",
        appId: step.appId,
        message:
          earlier !== undefined
            ? `"${step.appId}" ${step.version} does not satisfy both ${earlier.by} (${earlier.range}) and ${by} (${range}).`
            : `"${step.appId}" ${step.version} does not satisfy ${by} (${range}).`,
      })
    }
  }

  function noteInstalled(dep: AppCatalogDependency, by: string): void {
    const inst = installedById.get(dep.id)
    const seen = alreadyInstalled.get(dep.id) ?? {
      appId: dep.id,
      ...(inst?.version !== undefined ? { version: inst.version } : {}),
      requiredBy: [],
    }
    if (!seen.requiredBy.includes(by)) seen.requiredBy.push(by)
    alreadyInstalled.set(dep.id, seen)
    if (dep.version === undefined) return
    if (inst?.version === undefined || !satisfies(inst.version, dep.version)) {
      problems.push({
        code: "installed-version-mismatch",
        appId: dep.id,
        message: `"${dep.id}" is installed at ${inst?.version ?? "an unknown version"}, but "${by}" needs ${dep.version}. Update it with app_resync first.`,
      })
    }
  }

  const isFound = (r: Found | { unreadable: string } | undefined): boolean => r !== undefined && !("unreadable" in r)

  async function noteOptional(dep: AppCatalogDependency, by: string): Promise<void> {
    const state: PlanOptionalDependency["state"] = installedById.has(dep.id)
      ? "installed"
      : isFound(await lookup(dep.id))
        ? "available"
        : "absent-from-catalog"
    const seen = optional.get(dep.id) ?? { appId: dep.id, requiredBy: [], state, ...(dep.version !== undefined ? { range: dep.version } : {}) }
    if (!seen.requiredBy.includes(by)) seen.requiredBy.push(by)
    optional.set(dep.id, seen)
  }

  async function visit(appId: string, by: string | undefined, range: string | undefined, rootFound?: Found | { unreadable: string }): Promise<void> {
    const existing = done.get(appId)
    if (existing !== undefined) {
      addRequirer(existing, by, range)
      return
    }
    if (order.length + inProgress.length >= MAX_PLAN_APPS) {
      if (!tooLarge) problems.push({ code: "too-large", message: `The plan needs more than ${MAX_PLAN_APPS} apps.` })
      tooLarge = true
      return
    }
    const found = rootFound ?? (await lookup(appId))
    if (found === undefined) {
      problems.push({
        code: "not-found",
        appId,
        message: by !== undefined ? `No catalog lists "${appId}", required by "${by}".` : `No catalog lists "${appId}".`,
      })
      return
    }
    if ("unreadable" in found) {
      problems.push({ code: "unreadable", appId, message: found.unreadable })
      return
    }
    const step: PlanStep = {
      appId: found.appId,
      ...(found.name !== undefined ? { name: found.name } : {}),
      ...(found.version !== undefined ? { version: found.version } : {}),
      source: found.source,
      origin: found.origin,
      ...(found.catalogUrl !== undefined ? { catalogUrl: found.catalogUrl } : {}),
      ...(found.entry !== undefined ? { entry: found.entry } : {}),
      ...(found.ownerOpens !== undefined ? { ownerOpens: [...found.ownerOpens] } : {}),
      ...(found.linkRouteAdded !== undefined ? { linkRouteAdded: found.linkRouteAdded } : {}),
      requiredBy: [],
      ranges: [],
    }
    addRequirer(step, by, range)
    inProgress.push(found.appId)
    for (const dep of found.dependencies) {
      // An optional entry naming the app itself is a grant to its own agents (`requires.apps[].tools`), not a
      // dependency: it is neither planned, listed as optional nor a cycle. A non-optional one stays a cycle.
      if (dep.optional === true && dep.id === found.appId) continue
      if (dep.optional !== true) required.add(dep.id)
      const loopAt = inProgress.indexOf(dep.id)
      if (loopAt !== -1) {
        const path = [...inProgress.slice(loopAt), dep.id]
        problems.push({ code: "cycle", appId: dep.id, path, message: `Dependency cycle: ${path.join(" -> ")}.` })
      } else if (installedById.has(dep.id)) {
        if (dep.optional === true) await noteOptional(dep, found.appId)
        else noteInstalled(dep, found.appId)
      } else if (dep.optional === true) {
        await noteOptional(dep, found.appId)
      } else {
        await visit(dep.id, found.appId, dep.version)
      }
    }
    inProgress.pop()
    done.set(found.appId, step)
    order.push(found.appId)
  }

  if ("dir" in input.root) {
    const found = await fromDir(input.root.dir, "local directory")
    await visit("unreadable" in found ? input.root.dir : found.appId, undefined, undefined, found)
  } else {
    await visit(input.root.appId, undefined, undefined)
  }

  const steps = order.map(id => done.get(id) as PlanStep)
  const rootId = steps[steps.length - 1]?.appId ?? ("dir" in input.root ? input.root.dir : input.root.appId)
  return {
    root: rootId,
    steps,
    alreadyInstalled: [...alreadyInstalled.values()],
    // An app a requester needs is not "optional" for the screen: it is in the steps or already installed.
    optional: [...optional.values()].filter(o => !done.has(o.appId) && !alreadyInstalled.has(o.appId) && !required.has(o.appId)),
    problems,
    installable: problems.length === 0 && steps.length > 0,
  }
}
