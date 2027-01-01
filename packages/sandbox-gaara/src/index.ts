/**
 * @agentproto/sandbox-gaara: Gaara `SandboxProvider` for @agentproto/sandbox.
 *
 * Kept apart from `@agentproto/sandbox` so the provider-agnostic core stays
 * free of vendor code (there is no SDK here: a plain typed `fetch` client).
 * See AIP-36 (SANDBOX.md).
 */

export {
  GaaraApiError,
  GaaraClient,
  isGaaraCapacityError,
  isGaaraNotFound,
  type GaaraAtStop,
  type GaaraClientOpts,
  type GaaraCommandRead,
  type GaaraCreateInput,
  type GaaraExecResult,
  type GaaraPort,
  type GaaraSandbox,
  type GaaraSize,
} from "./api.js"
export {
  AGENTPROTO_LABEL,
  AUTH_TOKEN_ENV_VAR,
  ENV_FILE_PATH,
  SUPERVISOR_DIR,
  createGaaraSandboxProvider,
  gaaraSandboxProvider,
  type GaaraSandboxSpecConfig,
} from "./provider.js"
