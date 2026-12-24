import type { AppSetupStep } from "@agentproto/app"
import { authProfileKind } from "./auth-profile.js"
import { checkKind } from "./check.js"
import { choiceKind } from "./choice.js"
import { externalKind } from "./external.js"
import { promptKind } from "./prompt.js"
import type { StepKind } from "./types.js"

const KINDS: Readonly<Record<string, StepKind<never>>> = {
  prompt: promptKind as StepKind<never>,
  choice: choiceKind as StepKind<never>,
  external: externalKind as StepKind<never>,
  check: checkKind as StepKind<never>,
  "auth-profile": authProfileKind as StepKind<never>,
}

export function kindFor(step: AppSetupStep): StepKind | undefined {
  return Object.prototype.hasOwnProperty.call(KINDS, step.kind) ? (KINDS[step.kind] as unknown as StepKind) : undefined
}

/**
 * Why this host cannot run the step, or undefined when it can. A kind or
 * option the host does not implement fails closed (`setup_unsupported_step`):
 * it is never skipped silently.
 */
export function unsupportedReason(step: AppSetupStep): string | undefined {
  if (!kindFor(step)) return `step kind '${step.kind}' is not supported by this host.`
  if (step.kind === "prompt" && (step as { type?: string }).type === "secret") {
    return "a secret prompt is not supported by this host."
  }
  if (step.kind === "auth-profile" && (step as { harnesses?: unknown }).harnesses !== undefined) {
    return "an auth-profile step restricted to harnesses is not supported by this host."
  }
  const persist = (step as { persist?: { env?: string; secret_slug?: string; cmd?: string } }).persist
  if (persist && (persist.env !== undefined || persist.secret_slug !== undefined || persist.cmd !== undefined)) {
    return "only persist.answer is supported by this host."
  }
  return undefined
}
