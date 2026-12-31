import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { versionSatisfies } from "@agentproto/app"
import type { AppRegistry, InstalledApp } from "../registry.js"
import { appHoldingFolder, inspectLeftoverFolder } from "./folder-holder.js"
import type { StagedApp } from "../remote-install.js"
import type { performInstall as PerformInstall } from "../tools.js"
import type { InstallPlan, LocalRequirements, PlanStep } from "./dependency-plan.js"
import { runInstallPreflight, type InstallPreflightCheck } from "./preflight.js"
import type { RemoveAppResult } from "./remove-app.js"
import type { LinkRouteNote } from "./owner-opens.js"

type InstallOutcome = Awaited<ReturnType<typeof PerformInstall>>

/** What running a plan needs: the same install functions `app_install` uses, and the removal `app_uninstall` uses. */
export interface ApplyInstallPlanDeps {
  readonly appRegistry: AppRegistry
  readonly appsDir: string
  readonly preflightChecks: readonly InstallPreflightCheck[]
  readonly readLocalRequirements: (dir: string) => Promise<LocalRequirements | { problem: string } | undefined>
  /** `app_install {dir}`. */
  readonly installDir: (dir: string) => Promise<InstallOutcome>
  readonly stageFromUrl: (input: { url: string; ref?: string; subdir?: string; sha?: string; sha256?: string; catalogUrl?: string }) => Promise<StagedApp>
  readonly installStaged: (staged: StagedApp, dataDir?: string, allowBuild?: boolean, catalogUrl?: string) => Promise<InstallOutcome>
  readonly bindImportsAfterInstall: (record: InstalledApp) => Promise<{ bound: string[]; warnings: string[] } | undefined>
  readonly removeApp: (appId: string) => Promise<RemoveAppResult>
  /** Where the data of an app not yet installed would live (undefined when it cannot be resolved). */
  readonly resolveDataDir: (appId: string, dir: string) => Promise<string | undefined>
  readonly onAppsChanged: (() => void) | undefined
}

export interface AppliedStep extends LinkRouteNote {
  appId: string
  version?: string
  dir: string
  dataDir?: string
  unmetRequires?: unknown
  importBinding?: { bound: string[]; warnings: string[] }
}

export type ApplyInstallPlanResult =
  | {
      ok: true
      installed: AppliedStep[]
      skipped: { appId: string; version?: string; reason: string }[]
      /** Folders of an earlier installation that were set aside and could not be deleted: still there. */
      setAside?: string[]
    }
  | {
      ok: false
      code: "refused" | "plan-stale" | "step-failed"
      error: string
      rolledBack?: string[]
      rollbackIncomplete?: { appId: string; reason: string }[]
      /** Data folders left in place: they existed before their step, or were not known not to. */
      dataKept?: string[]
      /** State folders found after a removed step, left in place. */
      stateKept?: string[]
      /** Folders of an earlier installation that were set aside and not put back: still there, under this path. */
      setAside?: string[]
    }

interface Done {
  appId: string
  /** The data folder of the record after the step. */
  dataDir: string | undefined
  /** The data folder known before the step, and whether it existed. Removed again only when both are known, equal to `dataDir`, and it was not there. */
  dataDirBefore: string | undefined
  dataExisted: boolean
  stateDir: string | undefined
  /** The code folder of a remote step. */
  codeDir: string | undefined
  /** Where the folder of an earlier installation of this app was set aside before the step, if there was one. */
  aside: string | undefined
}

const PREFIX = "app_install_plan_apply"

function dependencyProblem(req: LocalRequirements, plan: InstallPlan, registry: AppRegistry): string | undefined {
  for (const dep of req.dependencies) {
    if (dep.optional === true) continue
    const planned = plan.steps.find(s => s.appId === dep.id)
    const installed = registry.getApp(dep.id)
    if (planned !== undefined) {
      // The version the plan brings, or the one installed since (a skipped step).
      const version = installed?.version ?? planned.version
      if (dep.version === undefined) continue
      try {
        if (version !== undefined && versionSatisfies(version, dep.version)) continue
      } catch {
        // an unreadable range does not hold
      }
      return `"${req.appId}" needs "${dep.id}" ${dep.version}, but the plan brings ${version ?? "no known version"}.`
    }
    if (installed !== undefined) {
      if (dep.version === undefined) continue
      try {
        if (installed.version !== undefined && versionSatisfies(installed.version, dep.version)) continue
      } catch {
        // an unreadable range does not hold
      }
    }
    return `"${req.appId}" declares a required app ("${dep.id}") that is not in the accepted plan.`
  }
  return undefined
}

/** D13: the APP.md that arrived is the one the plan named, and needs nothing the plan does not bring. */
function receivedProblem(step: PlanStep, req: LocalRequirements | { problem: string } | undefined, plan: InstallPlan, registry: AppRegistry): string | undefined {
  if (req === undefined) return `the APP.md of "${step.appId}" could not be read.`
  if ("problem" in req) return `the APP.md of "${step.appId}" cannot be used: ${req.problem}`
  if (req.appId !== step.appId) return `received app "${req.appId}" instead of "${step.appId}".`
  if (step.version !== undefined && req.version !== step.version) {
    return `received version ${req.version ?? "(none)"} of "${step.appId}" instead of ${step.version}.`
  }
  // A folder can change after the plan was read (a downloaded package is pinned): it may not open more than the plan showed.
  if (step.source.kind === "dir") {
    const added = (req.ownerOpens ?? []).filter(tool => !(step.ownerOpens ?? []).includes(tool))
    if (added.length > 0) return `"${step.appId}" now asks to open ${added.join(", ")} (ui.remote.open), which the accepted plan did not show. Ask for a new plan.`
  }
  return dependencyProblem(req, plan, registry)
}

function causeOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Install exactly the steps of a plan, in order, through the install functions
 * `app_install` uses. A failed step removes again every app this run
 * installed, in reverse order; an app already installed before the run is never
 * a step, so never touched. A data folder is removed only when it did not exist
 * before its step.
 */
export async function applyInstallPlan(
  deps: ApplyInstallPlanDeps,
  plan: InstallPlan,
  opts: { allowBuild?: boolean } = {},
): Promise<ApplyInstallPlanResult> {
  const { appRegistry } = deps
  // D14: what is installed now, against what the plan assumed.
  const skipped: { appId: string; version?: string; reason: string }[] = []
  const todo: { step: PlanStep; index: number }[] = []
  for (const [index, step] of plan.steps.entries()) {
    const now = appRegistry.getApp(step.appId)
    if (now === undefined) {
      todo.push({ step, index })
    } else if (now.version === step.version) {
      skipped.push({ appId: step.appId, ...(step.version !== undefined ? { version: step.version } : {}), reason: "already installed" })
    } else {
      return {
        ok: false,
        code: "plan-stale",
        error: `${PREFIX}: the plan is out of date ("${step.appId}" changed since it was computed); call app_install_plan again.`,
      }
    }
  }
  // D9: the same checks as when the plan was computed, before the first write.
  const refusals = await runInstallPreflight(plan.steps, deps.preflightChecks, { phase: "apply" })
  if (refusals.length > 0) {
    const first = refusals[0]!
    return {
      ok: false,
      code: "refused",
      error:
        `${PREFIX}: "${first.appId}" cannot be installed: ${first.reason}` +
        `${refusals.length > 1 ? ` (and ${refusals.length - 1} more: ${refusals.slice(1).map(r => r.appId).join(", ")})` : ""}. Nothing was installed.`,
    }
  }

  const done: Done[] = []
  /** Folders of an earlier installation that were set aside and are still there: not put back, or not deleted. */
  const setAsideLeft: string[] = []
  const installed: AppliedStep[] = []
  const total = plan.steps.length
  const lastIndex = total - 1

  const installStep = async (step: PlanStep, isRoot: boolean): Promise<({ ok: true; record: InstalledApp; done: Done } & LinkRouteNote) | { ok: false; error: string }> => {
    if (step.source.kind === "dir") {
      const dir = step.source.dir
      const problem = receivedProblem(step, await deps.readLocalRequirements(dir), plan, appRegistry)
      if (problem !== undefined) return { ok: false, error: problem }
      const dataDir = await deps.resolveDataDir(step.appId, dir)
      const dataExisted = dataDir !== undefined && existsSync(dataDir)
      const result = await deps.installDir(dir)
      if (!result.ok) return { ok: false, error: result.error }
      return {
        ok: true,
        record: result.record,
        ...(result.linkRouteAdded !== undefined ? { linkRouteAdded: result.linkRouteAdded } : {}),
        done: { appId: step.appId, dataDir: result.record.dataDir, dataDirBefore: dataDir, dataExisted, stateDir: result.record.stateDir, codeDir: undefined, aside: undefined },
      }
    }
    if (step.source.kind === "local") return { ok: false, error: `"${step.appId}" has no source to install from.` }
    const source = step.source
    // As `app_install` does: the catalog the step comes from lets the package be checked against what that catalog announces.
    const fromCatalog = step.catalogUrl !== undefined ? { catalogUrl: step.catalogUrl } : {}
    const staged = await deps.stageFromUrl(
      source.kind === "agentapp"
        ? { url: source.url, sha256: source.sha256, ...fromCatalog }
        : { url: source.url, sha: source.sha, ...(source.ref !== undefined ? { ref: source.ref } : {}), ...(source.subdir !== undefined ? { subdir: source.subdir } : {}), ...fromCatalog },
    )
    const target = join(deps.appsDir, staged.slug)
    const appDir = staged.subdir === "" ? target : join(target, staged.subdir)
    const problem = receivedProblem(step, await deps.readLocalRequirements(join(staged.tmpDir, staged.subdir)), plan, appRegistry)
    if (problem !== undefined) {
      await staged.discard().catch(() => undefined)
      return { ok: false, error: problem }
    }
    // The folder this package would be swapped into must not hold another app (an earlier step of the plan included).
    const folder = resolve(target)
    const holder = appHoldingFolder(appRegistry.listApps(), folder, step.appId)
    if (holder !== undefined) {
      await staged.discard().catch(() => undefined)
      return { ok: false, error: `the folder "${folder}" holds "${holder.appId}"; "${step.appId}" was not installed.` }
    }
    const dataDir = await deps.resolveDataDir(step.appId, appDir)
    const dataExisted = dataDir !== undefined && existsSync(dataDir)
    // A folder no installed app occupies is the rest of an earlier installation only if its APP.md names this app,
    // and only if no data lies inside it. Anything else is not ours to replace: refuse, and leave it as it is.
    // Checked after staging, right before the folder is set aside.
    let orphan = false
    if (existsSync(target)) {
      const found = await inspectLeftoverFolder({
        folder,
        appDir,
        appId: step.appId,
        dataDir,
        readIdentity: async dir => {
          const old = await deps.readLocalRequirements(dir)
          return old === undefined || "problem" in old ? undefined : { id: old.appId }
        },
      })
      if (found.kind === "foreign") {
        await staged.discard().catch(() => undefined)
        return {
          ok: false,
          error: `the folder "${found.folder}" already exists and does not hold "${step.appId}" (its APP.md is missing, unreadable or names another app); it was left untouched and "${step.appId}" was not installed.`,
        }
      }
      if (found.kind === "data-inside") {
        await staged.discard().catch(() => undefined)
        return {
          ok: false,
          error: `the data folder "${found.data}" of "${step.appId}" lies inside the folder "${found.folder}" of an earlier installation; both were left untouched and "${step.appId}" was not installed. Move the data out of that folder first.`,
        }
      }
      orphan = true
    }
    let aside: string | undefined
    if (orphan) {
      // Kept until the whole plan has succeeded; the name is of the kind `swapInStaged` uses for its own backup.
      aside = `${target}.old-${randomUUID().slice(0, 8)}`
      try {
        await rename(target, aside)
      } catch (err) {
        await staged.discard().catch(() => undefined)
        return { ok: false, error: `the folder "${folder}" of an earlier installation could not be set aside: ${causeOf(err)}` }
      }
    }
    const putBack = async (): Promise<void> => {
      if (aside === undefined) return
      try {
        await rm(target, { recursive: true, force: true })
        await rename(aside, target)
      } catch {
        setAsideLeft.push(aside)
      }
    }
    // Only the requested app may build, and only with the agreement's `allowBuild`.
    let result: InstallOutcome
    try {
      result = await deps.installStaged(staged, undefined, isRoot && opts.allowBuild === true, step.catalogUrl)
    } catch (err) {
      await putBack()
      throw err
    }
    if (!result.ok) {
      await putBack()
      return { ok: false, error: result.error }
    }
    return {
      ok: true,
      record: result.record,
      ...(result.linkRouteAdded !== undefined ? { linkRouteAdded: result.linkRouteAdded } : {}),
      done: {
        appId: step.appId,
        dataDir: result.record.dataDir,
        dataDirBefore: dataDir,
        dataExisted,
        stateDir: result.record.stateDir,
        codeDir: target,
        aside,
      },
    }
  }

  const rollBack = async (): Promise<{
    rolledBack: string[]
    rollbackIncomplete: { appId: string; reason: string }[]
    dataKept: string[]
    stateKept: string[]
  }> => {
    const rolledBack: string[] = []
    const rollbackIncomplete: { appId: string; reason: string }[] = []
    const dataKept: string[] = []
    const stateKept: string[] = []
    const order = [...done].reverse()
    for (const [i, d] of order.entries()) {
      let removed: RemoveAppResult
      try {
        removed = await deps.removeApp(d.appId)
      } catch (err) {
        removed = { ok: false, error: causeOf(err) }
      }
      if (!removed.ok) {
        // Stop here: the apps installed before this one stay, since it may need them.
        rollbackIncomplete.push({ appId: d.appId, reason: removed.error })
        for (const left of order.slice(i + 1)) {
          rollbackIncomplete.push({ appId: left.appId, reason: `left installed because "${d.appId}" could not be removed and may need it` })
        }
        // These apps stay installed, and so do the folders set aside for them.
        for (const left of order.slice(i)) if (left.aside !== undefined) setAsideLeft.push(left.aside)
        break
      }
      rolledBack.push(d.appId)
      // In doubt, keep: a data folder is removed only when it was known before the step that this very path did not exist.
      if (d.dataDir !== undefined) {
        if (d.dataDirBefore === d.dataDir && !d.dataExisted) await rm(d.dataDir, { recursive: true, force: true }).catch(() => undefined)
        else dataKept.push(d.dataDir)
      }
      if (d.stateDir !== undefined && existsSync(d.stateDir)) stateKept.push(d.stateDir)
      if (d.codeDir !== undefined) {
        // The new folder goes, the earlier one comes back to its place; if that fails, nothing is deleted.
        try {
          await rm(d.codeDir, { recursive: true, force: true })
          if (d.aside !== undefined) await rename(d.aside, d.codeDir)
        } catch {
          if (d.aside !== undefined) setAsideLeft.push(d.aside)
        }
      }
    }
    deps.onAppsChanged?.()
    return { rolledBack, rollbackIncomplete, dataKept, stateKept }
  }

  for (const { step, index } of todo) {
    let failure: string | undefined
    try {
      const r = await installStep(step, index === lastIndex)
      if (r.ok) {
        done.push(r.done)
        let importBinding: { bound: string[]; warnings: string[] } | undefined
        try {
          importBinding = await deps.bindImportsAfterInstall(r.record)
        } catch {
          // best effort, as in app_install
        }
        installed.push({
          appId: step.appId,
          ...(r.record.version !== undefined ? { version: r.record.version } : {}),
          dir: r.record.dir,
          ...(r.linkRouteAdded !== undefined ? { linkRouteAdded: r.linkRouteAdded } : {}),
          ...(r.record.dataDir !== undefined ? { dataDir: r.record.dataDir } : {}),
          ...(importBinding ? { importBinding } : {}),
        })
        continue
      }
      failure = r.error
    } catch (err) {
      failure = causeOf(err)
    }
    const back = await rollBack()
    const removedText = back.rolledBack.length > 0 ? `Removed again: ${back.rolledBack.join(", ")}. ` : ""
    const incompleteText =
      back.rollbackIncomplete.length > 0
        ? `Could not remove: ${back.rollbackIncomplete.map(r => `${r.appId} (${r.reason})`).join("; ")}.`
        : "Nothing was installed."
    const asideText = setAsideLeft.length > 0 ? ` Folders of an earlier installation, set aside and not put back: ${setAsideLeft.join(", ")}.` : ""
    return {
      ok: false,
      code: "step-failed",
      error: `${PREFIX}: step ${index + 1} of ${total} ("${step.appId}") failed: ${failure}. ${removedText}${incompleteText}${asideText}`,
      rolledBack: back.rolledBack,
      ...(back.rollbackIncomplete.length > 0 ? { rollbackIncomplete: back.rollbackIncomplete } : {}),
      ...(back.dataKept.length > 0 ? { dataKept: back.dataKept } : {}),
      ...(back.stateKept.length > 0 ? { stateKept: back.stateKept } : {}),
      ...(setAsideLeft.length > 0 ? { setAside: setAsideLeft } : {}),
    }
  }
  // The whole plan succeeded: only now are the folders of earlier installations deleted.
  for (const d of done) {
    if (d.aside === undefined) continue
    try {
      await rm(d.aside, { recursive: true, force: true })
    } catch {
      setAsideLeft.push(d.aside)
    }
  }
  if (installed.length > 0) deps.onAppsChanged?.()
  return { ok: true, installed, skipped, ...(setAsideLeft.length > 0 ? { setAside: setAsideLeft } : {}) }
}
