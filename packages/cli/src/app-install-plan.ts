/**
 * Reading and printing what `app_install_plan` / `app_install_plan_apply`
 * answer, for `agentproto app install <appId>`. Local mirrors of the shapes:
 * the CLI reads them as JSON, it does not import the daemon.
 */

export interface PlanStepView {
  appId: string
  name?: string
  version?: string
  origin?: string
  requiredBy?: string[]
}
export interface PlanProblemView {
  code: string
  appId?: string
  message: string
  path?: string[]
}
/** The daemon does not know the tool: it is older than this CLI. Any other error is not that. */
export function isUnknownPlanTool(text: string): boolean {
  return text.includes("Tool app_install_plan not found")
}

export interface InstallPlanView {
  root: string
  steps: PlanStepView[]
  alreadyInstalled?: { appId: string; version?: string }[]
  optional?: { appId: string; state?: string }[]
  problems?: PlanProblemView[]
  installable: boolean
  planToken?: string
  warnings?: string[]
}

export function parseInstallPlan(text: string | undefined): InstallPlanView | undefined {
  if (text === undefined) return undefined
  try {
    const parsed = JSON.parse(text) as Partial<InstallPlanView> | null
    if (parsed === null || typeof parsed !== "object" || typeof parsed.root !== "string" || !Array.isArray(parsed.steps)) return undefined
    return parsed as InstallPlanView
  } catch {
    return undefined
  }
}

/**
 * Whether the plan involves anything beyond the app asked for: another app to
 * install, or a problem about another app. Otherwise the install goes the way
 * it always did.
 */
export function needsAgreement(plan: InstallPlanView): boolean {
  return plan.steps.length > 1 || (plan.problems ?? []).some(p => p.appId !== plan.root) || (!plan.installable && (plan.problems ?? []).length > 0) || (plan.warnings ?? []).length > 0
}

/** What a successful `app_install_plan_apply` says, in lines: the apps installed, then any folder of an earlier installation left aside. */
export function describeApplied(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as { installed?: { appId?: unknown }[]; skipped?: { appId?: unknown }[]; setAside?: unknown } | null
    if (parsed === null || typeof parsed !== "object" || !Array.isArray(parsed.installed)) return [text]
    const ids = (list: { appId?: unknown }[] | undefined): string => (list ?? []).map(a => String(a.appId)).join(", ")
    const lines = [
      parsed.installed.length > 0
        ? `Installed ${ids(parsed.installed)}.`
        : Array.isArray(parsed.skipped) && parsed.skipped.length > 0
          ? `Nothing to install: ${ids(parsed.skipped)} already installed.`
          : "Nothing was installed.",
    ]
    const aside = Array.isArray(parsed.setAside) ? parsed.setAside.filter((x): x is string => typeof x === "string") : []
    if (aside.length > 0) lines.push(`Folders of an earlier installation, set aside and still there: ${aside.join(", ")}.`)
    return lines
  } catch {
    return [text]
  }
}

const label = (s: { appId: string; version?: string }): string => (s.version !== undefined ? `${s.appId} ${s.version}` : s.appId)

/** The plan in plain lines, as shown before anything is installed. */
export function describeInstallPlan(plan: InstallPlanView): string[] {
  const lines: string[] = []
  const problems = plan.problems ?? []
  if (!plan.installable) {
    lines.push(`"${plan.root}" cannot be installed yet:`)
    for (const p of problems) lines.push(`  - ${p.message}`)
    for (const w of plan.warnings ?? []) lines.push(`Warning: ${w}`)
    lines.push("Nothing was installed.")
    return lines
  }
  const last = plan.steps[plan.steps.length - 1]
  const others = plan.steps.slice(0, -1)
  lines.push(`Install ${plan.steps.length} apps:`)
  lines.push("")
  if (last !== undefined) {
    lines.push(`  ${label(last)}`)
    if (last.origin !== undefined) lines.push(`    From ${last.origin}`)
  }
  if (others.length > 0) {
    lines.push("")
    lines.push("Will also install")
    for (const s of others) {
      lines.push(`  - ${label(s)}${s.requiredBy !== undefined && s.requiredBy.length > 0 ? ` (needed by ${s.requiredBy.join(", ")})` : ""}`)
      if (s.origin !== undefined) lines.push(`    From ${s.origin}`)
    }
  }
  if ((plan.alreadyInstalled ?? []).length > 0) {
    lines.push("")
    lines.push("Already installed")
    for (const a of plan.alreadyInstalled ?? []) lines.push(`  - ${label(a)}`)
  }
  if ((plan.optional ?? []).length > 0) {
    lines.push("")
    lines.push("Optional (not installed by this action)")
    for (const o of plan.optional ?? []) lines.push(`  - ${o.appId}${o.state !== undefined ? ` (${o.state.replace(/-/g, " ")})` : ""}`)
  }
  for (const w of plan.warnings ?? []) lines.push(`Warning: ${w}`)
  return lines
}

/**
 * What a failed `app_install_plan_apply` says, in plain sentences: the error
 * as the daemon wrote it, then what was left where it was and why.
 */
export function describeApplyFailure(text: string): string[] {
  let body: {
    error?: unknown
    rollbackIncomplete?: unknown
    dataKept?: unknown
    stateKept?: unknown
    setAside?: unknown
  }
  try {
    body = JSON.parse(text) as typeof body
  } catch {
    return [text]
  }
  if (body === null || typeof body !== "object") return [text]
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
  const lines = [typeof body.error === "string" ? body.error.replace(/^app_install_plan_apply: /, "") : text]
  // The daemon's own sentence already says it ("Could not remove: ..."); say it again only when it did not.
  const stuck = Array.isArray(body.rollbackIncomplete) ? (body.rollbackIncomplete as { appId?: unknown; reason?: unknown }[]) : []
  if (stuck.length > 0 && !lines[0]!.includes("Could not remove")) {
    lines.push(`These apps are still installed: ${stuck.map(r => `${String(r.appId)} (${String(r.reason)})`).join("; ")}.`)
  }
  const data = list(body.dataKept)
  const state = list(body.stateKept)
  const aside = list(body.setAside)
  if (data.length > 0) lines.push(`Data folders left where they are, nothing of yours was deleted: ${data.join(", ")}.`)
  if (state.length > 0) lines.push(`State folders left where they are: ${state.join(", ")}.`)
  if (aside.length > 0) lines.push(`Folders of an earlier installation, set aside and still there: ${aside.join(", ")}.`)
  return lines
}
