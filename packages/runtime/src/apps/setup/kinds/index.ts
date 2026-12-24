import type { AppSetupPromptStep, AppSetupStep } from "@agentproto/app"
import { authProfileKind } from "./auth-profile.js"
import { checkKind } from "./check.js"
import { choiceKind } from "./choice.js"
import { externalKind } from "./external.js"
import { promptKind } from "./prompt.js"
import type { SetupDeps } from "../types.js"
import type { StepKind } from "./types.js"

const KINDS: Readonly<Record<string, StepKind>> = {
  prompt: promptKind,
  choice: choiceKind,
  external: externalKind,
  check: checkKind,
  "auth-profile": authProfileKind,
}

export function kindFor(step: AppSetupStep): StepKind | undefined {
  return Object.prototype.hasOwnProperty.call(KINDS, step.kind) ? KINDS[step.kind] : undefined
}

/**
 * Why this host cannot run the step, or undefined when it can. A kind or
 * option the host does not implement fails closed (`setup_unsupported_step`):
 * it is never skipped silently.
 */
export function unsupportedReason(step: AppSetupStep, deps: SetupDeps = {}): string | undefined {
  if (!kindFor(step)) return `step kind '${step.kind}' is not supported by this host.`
  if (step.kind === "prompt" && (step as { type?: string }).type === "secret") {
    return secretPromptUnsupported(step as AppSetupPromptStep, deps)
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

/**
 * A secret prompt is served by the host's own page and lands in the declared
 * `persist.secret_slug`; nothing else is supported (no `env`, no `cmd`), and a
 * slot this host cannot store fails closed rather than falling back to a
 * place a secret was never meant to go.
 */
function secretPromptUnsupported(step: AppSetupPromptStep, deps: SetupDeps): string | undefined {
  const persist = step.persist
  if (!persist || persist.secret_slug === undefined || persist.env !== undefined || persist.cmd !== undefined) {
    return "a secret prompt is supported only with persist.secret_slug."
  }
  if (!deps.protectedField) return "a secret prompt is not supported by this host: it serves no protected field."
  if (!deps.protectedField.supports(persist.secret_slug)) {
    return `this host has no store for the secret slot '${persist.secret_slug}'.`
  }
  return undefined
}
