/**
 * App setup engine (AIP-53 `setup[]`).
 *
 * One pass over the steps in declared order. Per step, in this order: `when`
 * (false: `not-applicable`), unsupported kind (named error), the ledger (a
 * `done` entry whose fingerprint still matches), `skip_if`, the kind's live
 * probe, then the kind's own action. `--force` ignores the ledger, `skip_if`
 * and the probes, never `when`. A `check` is evaluated on every pass and is
 * never ledgered as done.
 *
 * No terminal: answers arrive in {@link SetupInput}; host capabilities arrive
 * in {@link SetupDeps}.
 */

import type { AppSetupPromptStep, AppSetupStep } from "@agentproto/app"
import type { SetupLedgerRecord, SetupLedgerStep } from "@agentproto/provider-kit"
import { stepFingerprint } from "./fingerprint.js"
import { entryStatus, type AppSetupStore } from "./ledger.js"
import { kindFor, unsupportedReason } from "./kinds/index.js"
import type { KindResult } from "./kinds/types.js"
import {
  SetupInputError,
  type SetupDeps,
  type SetupInput,
  type SetupRunResult,
  type SetupStepReport,
  type SetupStepStatus,
} from "./types.js"

export interface RunSetupArgs {
  appId: string
  appVersion?: string
  steps: readonly AppSetupStep[]
  store: AppSetupStore
  deps?: SetupDeps
  input?: SetupInput
}

const answerKeyOf = (step: AppSetupStep): string => {
  const persist = (step as { persist?: { answer?: string } }).persist
  return persist?.answer ?? step.id
}

const sameValue = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

/** Whether an unsatisfied step keeps the app from being `ready`. */
function blocks(step: AppSetupStep, status: SetupStepStatus): boolean {
  if (step.optional === true) return false
  if (step.kind === "check" && (step as { severity?: string }).severity === "warn") return false
  return status === "pending" || status === "failed"
}

function validateInput(steps: readonly AppSetupStep[], input: SetupInput): void {
  const ids = new Set(steps.map(s => s.id))
  const unknown = (label: string, list: readonly string[]): void => {
    const bad = list.filter(id => !ids.has(id))
    if (bad.length > 0) throw new SetupInputError(`${label}: no such setup step: ${bad.join(", ")}`)
  }
  unknown("only", input.only ?? [])
  unknown("decline", input.decline ?? [])
  unknown("answers", Object.keys(input.answers ?? {}))
  // A secret is typed in the page the host serves, never passed as an answer:
  // refused before any step runs, whatever the ledger or `only` say.
  const secrets = steps.filter(s => s.kind === "prompt" && (s as AppSetupPromptStep).type === "secret" && input.answers?.[s.id] !== undefined)
  if (secrets.length > 0) {
    throw new SetupInputError(`answers: step ${secrets.map(s => `'${s.id}'`).join(", ")} is a secret and is never accepted as an answer; it is typed in the page the host serves (see needs.url).`)
  }
}

export async function runAppSetup(args: RunSetupArgs): Promise<SetupRunResult> {
  const { appId, steps, store } = args
  const deps = args.deps ?? {}
  const input = args.input ?? {}
  const dryRun = input.dryRun === true
  const force = input.force === true
  validateInput(steps, input)

  const now = (): string => (deps.now?.() ?? new Date()).toISOString()
  const prior = await store.read()
  const entries = new Map<string, SetupLedgerStep>()
  for (const e of prior?.steps ?? []) entries.set(e.id, e)
  const answers: Record<string, unknown> = { ...(prior?.answers ?? {}) }

  const only = input.only && input.only.length > 0 ? new Set(input.only) : undefined
  const decline = new Set(input.decline ?? [])
  const reports: SetupStepReport[] = []
  const errors: SetupRunResult["errors"] = []
  const changedAnswers = new Set<string>()
  /** Current status of each step already visited, for `when`. */
  const visited = new Map<string, { status: SetupStepStatus; key: string }>()
  const touched = new Map<string, SetupLedgerStep>()
  let aborted = false

  const validEntry = (step: AppSetupStep): SetupLedgerStep | undefined => {
    const e = entries.get(step.id)
    return e && e.fingerprint === stepFingerprint(step) ? e : undefined
  }
  /** The report of a step this pass does not run: whatever the ledger says. */
  const fromLedger = (step: AppSetupStep): SetupStepReport => {
    const e = step.kind === "check" ? undefined : validEntry(step)
    const stale = step.when !== undefined && changedAnswers.has(step.when.step)
    const status: SetupStepStatus = e && !stale ? entryStatus(e) : "pending"
    if (stale && e) touched.set(step.id, { ...e, status: "pending", at: now() })
    return { id: step.id, kind: step.kind, status, ran: false, ...(status === "done" ? { satisfiedBy: "ledger" as const } : {}) }
  }
  const record = (step: AppSetupStep, status: SetupStepStatus, extra: Partial<SetupLedgerStep> = {}): void => {
    // A check is never ledgered: it is evaluated again on every pass.
    if (step.kind === "check") return
    const at = now()
    touched.set(step.id, {
      id: step.id,
      status,
      at,
      ...(args.appVersion !== undefined ? { appVersion: args.appVersion } : {}),
      fingerprint: stepFingerprint(step),
      ...(status === "done" ? { completedAt: at } : {}),
      ...extra,
    })
  }
  const conditionHolds = (step: AppSetupStep): boolean => {
    const w = step.when
    if (!w) return true
    const dep = visited.get(w.step)
    if (w.done !== undefined) {
      const complete = dep?.status === "done" || dep?.status === "skipped"
      return w.done ? complete : !complete
    }
    return dep !== undefined && dep.status !== "not-applicable" && sameValue(answers[dep.key], w.equals)
  }

  for (const step of steps) {
    const key = answerKeyOf(step)
    if (aborted || (only && !only.has(step.id))) {
      const r = fromLedger(step)
      // `when` must still see this step's real standing.
      const when = step.when
      if (when && !conditionHolds(step)) r.status = "not-applicable"
      reports.push(r)
      visited.set(step.id, { status: r.status, key })
      continue
    }

    const report: SetupStepReport = { id: step.id, kind: step.kind, status: "pending", ran: false }
    reports.push(report)
    const finish = (status: SetupStepStatus): void => {
      report.status = status
      visited.set(step.id, { status, key })
    }

    // 1. when
    if (!conditionHolds(step)) {
      finish("not-applicable")
      record(step, "not-applicable")
      continue
    }

    // 2. unsupported kind or option: named error, the other steps carry on
    const unsupported = unsupportedReason(step, deps)
    if (unsupported) {
      finish("failed")
      report.error = { code: "setup_unsupported_step", message: unsupported }
      errors.push({ code: "setup_unsupported_step", stepId: step.id, message: unsupported })
      record(step, "failed")
      continue
    }
    const kind = kindFor(step)!
    const isCheck = step.kind === "check"
    const stale = step.when !== undefined && changedAnswers.has(step.when.step)
    const entry = isCheck || stale ? undefined : validEntry(step)

    // explicit decline of an optional step
    if (decline.has(step.id)) {
      if (step.optional === true) {
        finish("declined")
        record(step, "declined")
      } else {
        const message = `step '${step.id}' is not optional and cannot be declined.`
        finish("failed")
        report.error = { code: "setup_failed", message }
        errors.push({ code: "setup_failed", stepId: step.id, message })
      }
      continue
    }

    // 3. ledger: a `done` entry under the same fingerprint is not replayed
    if (!force && entry) {
      const status = entryStatus(entry)
      const explicit = only?.has(step.id) === true
      if (status === "done" || status === "skipped" || (status === "declined" && !explicit)) {
        finish(status)
        report.satisfiedBy = "ledger"
        if (entry.skippedViaSkipIf) report.skippedViaSkipIf = true
        if (entry.persistedTo) report.persistedTo = entry.persistedTo
        continue
      }
    }

    // 4. skip_if (cmd-bearing: explicit consent, never implied by `yes`)
    const skipIf = (step as AppSetupPromptStep).skip_if
    if (!force && skipIf && !isCheck) {
      report.command = skipIf.cmd
      if (input.allowSetupCmd !== true) {
        finish("pending")
        report.reason = "evaluating skip_if runs a command and needs explicit consent (allowSetupCmd)"
        report.error = { code: "setup_consent_required", message: report.reason }
        errors.push({ code: "setup_consent_required", stepId: step.id, message: report.reason })
        record(step, "pending")
        continue
      }
      if (!dryRun && deps.runCommand) {
        let code: number | undefined
        try {
          code = (await deps.runCommand(skipIf.cmd)).exitCode
        } catch {
          code = undefined
        }
        if (code !== undefined && code === (skipIf.exit_code ?? 0)) {
          finish("skipped")
          report.skippedViaSkipIf = true
          record(step, "skipped", { skippedViaSkipIf: true })
          continue
        }
      }
    }

    // 5. live probe: converge when the ledger was lost
    if (!force && !isCheck && !stale && kind.probe) {
      // A probe that throws is no proof of anything: fall through to the step's own action.
      const found = await kind.probe({ appId, step, input, deps, answers, answerKey: key, current: answers[key] }).catch(() => null)
      if (found) {
        if (found.answer !== undefined) answers[key] = found.answer
        finish("done")
        report.satisfiedBy = "probe"
        const persistedTo = persistedToOf(step).persistedTo
        if (persistedTo) report.persistedTo = persistedTo
        record(step, "done", persistedTo ? { persistedTo } : {})
        continue
      }
    }

    // 6. the kind's own action
    let result: KindResult
    try {
      result = await kind.run({ appId, step, input, deps, answers, answerKey: key, current: answers[key] })
    } catch (err) {
      result = { status: "failed", code: "setup_failed", message: err instanceof Error ? err.message : String(err) }
    }
    report.ran = true
    if (result.status === "done") {
      finish("done")
      if (result.live) report.live = true
      if (result.answer !== undefined) {
        if (!sameValue(answers[key], result.answer)) changedAnswers.add(step.id)
        answers[key] = result.answer
      }
      const persistedTo = result.persistedTo ?? persistedToOf(step).persistedTo
      if (persistedTo) report.persistedTo = persistedTo
      // A check is never ledgered as done: a pass leaves no entry at all.
      if (!isCheck) record(step, "done", persistedTo ? { persistedTo } : {})
    } else if (result.status === "pending") {
      finish("pending")
      report.reason = result.reason
      if (result.needs) report.needs = result.needs
      if (result.command) report.command = result.command
      if (result.code) {
        report.error = { code: result.code, message: result.reason }
        errors.push({ code: result.code, stepId: step.id, message: result.reason })
      }
      record(step, "pending")
    } else {
      finish("failed")
      if (result.live) report.live = true
      report.reason = result.message
      report.error = { code: result.code, message: result.message }
      const stop = result.blocking !== false
      // A `warn` check reports and carries on; anything else fails the pass.
      if (stop) {
        errors.push({ code: result.code, stepId: step.id, message: result.message })
        aborted = result.code === "setup_failed"
      }
      record(step, "failed")
    }
  }

  const pending = steps.filter((s, i) => blocks(s, reports[i]!.status)).map(s => s.id)
  const result: SetupRunResult = {
    appId,
    state: pending.length === 0 ? "ready" : "required",
    dryRun,
    steps: reports,
    pending,
    errors,
    answers,
  }

  if (!dryRun) {
    // Merge: entries of steps this pass did not touch stay (a removed step's entry is ignored, not erased).
    const merged = new Map(entries)
    for (const step of steps) {
      if (step.kind === "check" && !touched.has(step.id)) merged.delete(step.id)
    }
    for (const [id, e] of touched) merged.set(id, e)
    const next: SetupLedgerRecord = {
      slug: prior?.slug ?? "",
      completedAt: result.state === "ready" ? now() : "",
      steps: [...merged.values()],
      answers,
    }
    await store.write(next)
  }
  return result
}

function persistedToOf(step: AppSetupStep): { persistedTo?: string } {
  const persist = (step as { persist?: { answer?: string; secret_slug?: string } }).persist
  if (persist?.secret_slug !== undefined) return { persistedTo: `secret:${persist.secret_slug}` }
  return persist?.answer !== undefined ? { persistedTo: `answers.${persist.answer}` } : {}
}
