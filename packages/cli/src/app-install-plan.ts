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
  return plan.steps.length > 1 || (plan.problems ?? []).some(p => p.appId !== plan.root)
}

const label = (s: { appId: string; version?: string }): string => (s.version !== undefined ? `${s.appId} ${s.version}` : s.appId)

/** The plan in plain lines, as shown before anything is installed. */
export function describeInstallPlan(plan: InstallPlanView): string[] {
  const lines: string[] = []
  const problems = plan.problems ?? []
  if (!plan.installable) {
    lines.push(`"${plan.root}" cannot be installed yet:`)
    for (const p of problems) lines.push(`  - ${p.message}`)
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
    dataKept?: unknown
    codeKept?: unknown
    stateKept?: unknown
  }
  try {
    body = JSON.parse(text) as typeof body
  } catch {
    return [text]
  }
  if (body === null || typeof body !== "object") return [text]
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [])
  const lines = [typeof body.error === "string" ? body.error.replace(/^app_install_plan_apply: /, "") : text]
  const data = list(body.dataKept)
  const code = list(body.codeKept)
  const state = list(body.stateKept)
  if (data.length > 0) lines.push(`Data folders left where they are, nothing of yours was deleted: ${data.join(", ")}.`)
  if (code.length > 0) lines.push(`App folders that were already there and were left in place: ${code.join(", ")}.`)
  if (state.length > 0) lines.push(`State folders left where they are: ${state.join(", ")}.`)
  return lines
}
