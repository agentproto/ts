import type { AppSetupStep } from "@agentproto/app"
import type { SetupDeps, SetupErrorCode, SetupInput, SetupNeeds } from "../types.js"

export interface KindCtx<S extends AppSetupStep = AppSetupStep> {
  appId: string
  step: S
  input: SetupInput
  deps: SetupDeps
  /** Non-secret answers recorded so far (by dotted key). */
  answers: Readonly<Record<string, unknown>>
  /** Key under which this step's answer is recorded. */
  answerKey: string
  /** The step's own current answer, when recorded. */
  current: unknown
}

export type KindResult =
  | { status: "done"; answer?: unknown; persistedTo?: string; live?: boolean }
  | { status: "pending"; reason: string; needs?: SetupNeeds; code?: SetupErrorCode; command?: string }
  | { status: "failed"; code: SetupErrorCode; message: string; live?: boolean; blocking?: boolean }

export interface StepKind<S extends AppSetupStep = AppSetupStep> {
  /**
   * Live check that the step is already satisfied (AIP-53 idempotence rule 4):
   * lets setup converge on a machine whose ledger was lost. Must not read or
   * show a secret value. Returns the recorded answer, if the kind has one.
   */
  probe?(ctx: KindCtx<S>): Promise<{ answer?: unknown } | null>
  run(ctx: KindCtx<S>): Promise<KindResult>
}
