import type { BoxLoginDecl } from "../accounts/box-login-bridge.js"

/**
 * One subscription (OAuth/bearer) surface — mirrors the driver's
 * `AgentCliAuthSubscription`. `external: true` (codex/mastracode/
 * opencode) ⇒ file-based: the CLI reads its own local-login file, so
 * `setEnv` is absent and the runtime injects NO bearer — it only scrubs the
 * conflicting api-key vars.
 */
export interface AuthSubscriptionSurface {
  /** Env var SET to the resolved subscription credential — absent for an
   *  {@link external} surface. */
  setEnv?: string
  external?: boolean
  conflictEnv?: string[]
  unsetEnvAdd?: string[]
  /** Provider scope for a multi-provider adapter's surface — pi's
   *  `ANTHROPIC_OAUTH_TOKEN` is an anthropic-only door; mastracode/opencode's
   *  file-based ChatGPT login is an openai-only door alongside their
   *  anthropic one. When set, this surface only MATCHES a spawn whose
   *  resolved provider equals this id (see `subscriptionSurfaceFor`).
   *  Omitted for a fixed-provider adapter (claude-code, codex) — their
   *  descriptor-level `provider` already pins it. */
  provider?: string
  /** BOX-LOGIN BRIDGE declaration — see `box-login-bridge.ts`. Only valid on
   *  an {@link external} surface (the schema enforces that): how the host
   *  re-creates a REDACTED copy of this file-based login inside a sandbox
   *  box, which boots with neither the host's login file nor its keychain.
   *  `keep` is the allowlist; refresh-like keys are dropped unconditionally
   *  even when keep-listed. */
  boxLogin?: BoxLoginDecl
  /** Env that makes the CLI use its own stored login even from an isolated
   *  config dir. Used instead of the credential when that credential was read
   *  out of this very login (see `ResolvedAuthSpec.nativeLogin`). */
  nativeLogin?: { env: Record<string, string> }
}
