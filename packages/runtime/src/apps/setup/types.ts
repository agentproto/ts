/**
 * App setup engine: shared types (AIP-53 `setup[]`).
 *
 * The engine never touches a terminal. Every answer a step needs is injected
 * through {@link SetupInput}, and everything a step would reach for on the
 * host (auth profiles, a read-only tool call, a shell command) is a
 * {@link SetupDeps} member, so the tool, the command and the tests share one
 * engine.
 */

import type { AppSetupStep } from "@agentproto/app"
import type { SetupStepStatus } from "@agentproto/provider-kit"

export type { SetupStepStatus }

/** Named errors of AIP-53 `Errors`. */
export type SetupErrorCode =
  | "setup_failed"
  | "setup_unsupported_step"
  | "setup_consent_required"

/** What one run is asked to do. Mirrors `app_setup_run`'s input one to one. */
export interface SetupInput {
  /** Restrict to these step ids, in declared order. */
  only?: readonly string[]
  /** Ignore the ledger, `skip_if` and the probes. `when` is still honoured. */
  force?: boolean
  /** Resolve and report what would run; spawn nothing, write nothing. */
  dryRun?: boolean
  /** Headless: apply every `default` that exists. Never implies command consent. */
  yes?: boolean
  /** Injected answers by step id (`prompt` / `choice` value, `external` confirmation). */
  answers?: Readonly<Record<string, string | boolean>>
  /** Optional steps the user declines. */
  decline?: readonly string[]
  /** Explicit consent to run app-supplied commands (`check.cmd`, `skip_if.cmd`). */
  allowSetupCmd?: boolean
}

/** Host capabilities a step may use. Every member is optional: absent means unavailable. */
export interface SetupDeps {
  /** Enabled-or-not auth profiles of the host store. */
  listAuthProfiles?: () => Promise<readonly { id: string; disabled?: boolean }[]>
  /** Call a host tool for `check.tool`. Only called for tools `toolAllowed` admits. */
  callTool?: (id: string, args: Record<string, unknown>) => Promise<unknown>
  /** Whether this app may call that tool for a check (read-only host tools only). */
  toolAllowed?: (id: string) => boolean
  /** Run a shell command; only ever called with explicit consent. */
  runCommand?: (cmd: string) => Promise<{ exitCode: number }>
  /** The host-served field for a `secret` prompt. Absent: a secret prompt is unsupported. */
  protectedField?: ProtectedFieldDeps
  now?: () => Date
}

/**
 * What the engine needs of the host-served protected field. The engine never
 * sees a secret value: it asks whether a slot can be served, whether it
 * already holds a value, and where the page lives.
 */
export interface ProtectedFieldDeps {
  /** Whether this host can store a value under that `persist.secret_slug`. */
  supports(slug: string): boolean
  /** Whether the slot already holds a value (existence only, never the value). */
  isStored(slug: string): Promise<boolean>
  /** Path of the page that collects the value, for this app and step. */
  pageUrl(appId: string, stepId: string): string
}

/** What a surface must show or collect to move a pending step on. */
export interface SetupNeeds {
  /** `answer`: a value; `confirm`: the user acts elsewhere and confirms (`answers[id] = true`);
   *  `protected`: a secret, typed by the person in a page the daemon serves, never passed to a tool. */
  type: "answer" | "confirm" | "protected"
  prompt?: string
  options?: readonly { value: string; label: string }[]
  default?: unknown
  /** `external`: the full URL, shown before anything is opened. `protected`: the host page path where the value is typed. */
  url?: string
}

export interface SetupStepReport {
  id: string
  kind: string
  status: SetupStepStatus
  /** True when the step's own action ran in this pass (not skipped by ledger or probe). */
  ran: boolean
  /** How a satisfied step was found satisfied without running. */
  satisfiedBy?: "ledger" | "probe"
  /** `check` only: the status comes from a live evaluation and is never ledgered as done. */
  live?: boolean
  reason?: string
  needs?: SetupNeeds
  persistedTo?: string
  skippedViaSkipIf?: boolean
  /** Verbatim command text of a cmd-bearing step (dry-run and consent prompts). */
  command?: string
  error?: { code: SetupErrorCode; message: string }
}

export interface SetupRunResult {
  appId: string
  /** `ready` when no applicable non-optional step is unsatisfied. */
  state: "ready" | "required"
  dryRun: boolean
  steps: SetupStepReport[]
  /** Ids of the unsatisfied non-optional steps. */
  pending: string[]
  errors: { code: SetupErrorCode; stepId: string; message: string }[]
  /** Non-secret answers recorded so far. */
  answers: Record<string, unknown>
}

/** A request the engine refuses before running anything (bad step id, bad answer shape). */
export class SetupInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SetupInputError"
  }
}

export type SetupStep = AppSetupStep
