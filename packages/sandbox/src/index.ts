/**
 * @agentproto/sandbox — AIP-36 SANDBOX.md `defineSandbox` reference impl.
 *
 * A composable schema block defining the `sandbox` field — provider, config, command env, network egress, resource limits — for any manifest that names a compute environment for agent-issued shell commands. Sibling primitive to STORAGE.md (AIP-35); inline or ref, mirroring AIP-17 RUNNER and AIP-19 SECRETS.
 *
 * Spec: https://agentproto.sh/docs/aip-36
 *
 * Authoring paths:
 *   - TS:  `defineSandbox({...})` → `SandboxHandle`
 *   - MD:  `parseSandboxManifest(src) → sandboxFromManifest({...})` → `SandboxHandle`
 */

export const SPEC_NAME = "sandbox/v1" as const
export const SPEC_VERSION = "1.0.0-alpha" as const

export { defineSandbox } from "./define-sandbox.js"
export type {
  SandboxDefinition,
  SandboxHandle,
  SandboxRuntimeInput,
  SandboxRuntimeHandle,
} from "./types.js"

/** The AIP-36 frontmatter zod schema, under the name consumers that accept
 *  an inline `SandboxSpec` (e.g. `@agentproto/runtime`'s `agent_start.sandbox`)
 *  validate against. Same schema `define-sandbox.ts`/`manifest/index.ts` use. */
export { sandboxFrontmatterSchema as SandboxSpecSchema } from "./schema.js"
export { INSTALL_ADAPTERS_RENAMED, renamedSandboxKeyError } from "./renamed-keys.js"

export {
  createSandboxAgentSessionHost,
  exposePort,
  SandboxPortExposureUnsupportedError,
  SandboxBoxGoneError,
  isSandboxBoxGoneError,
  SandboxBootCancelledError,
  isSandboxBootCancelledError,
  SandboxEgressAllCoolingError,
  isSandboxEgressAllCoolingError,
  SandboxHostBootFailedError,
  type SandboxSpec,
  type BootedSandbox,
  type SandboxBootOpts,
  type SandboxEgressCooldown,
  type SandboxEgressCoolingSlot,
  type SandboxEgressHealthView,
  type SandboxEgressSlot,
  type SandboxExecOpts,
  type SandboxExecResult,
  type SandboxProvider,
  type SandboxProbeResult,
  type SandboxStatus,
  type SandboxProviderChoice,
  type SandboxProviderBox,
  type SandboxBox,
  type SandboxUsageWindow,
  type SandboxSecretsConfig,
  type CreateSandboxAgentSessionHostOpts,
  type SandboxAgentSessionHost,
} from "./agent-session-host.js"

export {
  EXEC_ERROR_COMMAND_MAX_CHARS,
  shortenCommand,
  scrubCommandFromMessage,
} from "./exec-errors.js"

export { SandboxQuotaError, isSandboxQuotaError } from "./quota-error.js"

export { resolveLifecyclePolicy, type SandboxLifecyclePolicy } from "./lifecycle.js"

export {
  requireSandboxEgressCredentials,
  SandboxEgressCredentialUnsupportedError,
  type SandboxEgressCredentials,
} from "./egress-credentials.js"

export {
  bootstrapDaemon,
  daemonAuthConfigCommand,
  DaemonBootstrapError,
  DaemonBootstrapExecError,
  DaemonBootstrapWriteError,
  DaemonBootstrapHealthTimeoutError,
  DaemonBootstrapSecretError,
  type DaemonBootstrapErrorCode,
  type DaemonBootstrapExecResult,
  type DaemonBootstrapFetch,
  type DaemonBootstrapOptions,
  type DaemonBootstrapPrimitives,
  type DaemonBootstrapResult,
  type DaemonSupervisorStrategy,
} from "./daemon-bootstrap.js"
