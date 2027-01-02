/**
 * @agentproto/auth — AIP-50 AUTH.md reference implementation.
 *
 * Public API:
 *   defineAuthProvider(def)           — TS-literal authoring (frozen handle)
 *   parseAuthProviderManifest(source) — .md authoring (gray-matter + Zod)
 *   registerAuthProvider(handle)      — extend the module-level registry
 *   getAuthProvider(id)               — lookup by vendor id
 *   listAuthProviderIds()             — enumerate known providers
 *   discoverEndpoints(apiBase)        — two-hop PRM → AS metadata discovery
 *   runAuthFlow(provider, opts)       — resolve + discover + dispatch to engine
 *   FLOW_ENGINES                      — registered flow engines (pat, …)
 *   CeremonyRequiredError             — thrown by device-code's refreshOnly
 *                                        mode when only an interactive
 *                                        ceremony would satisfy the request
 *   writeKeychainToken(svc, acct, t)  — persist a credential to Keychain
 *   readKeychainToken(svc, acct)      — read a credential from Keychain
 *   resolveAccount(acct, server)      — expand {server} template
 *   KeychainStore / MemoryStore / FileStore — built-in CredentialStore backends
 *   resolveStoreRef(spec, server)     — map a TokenStoreSpec to a StoreRef
 *   CredentialBroker                  — path → ready-to-use auth headers
 *   AuthProfile / AuthMethod          — named, endpoint-scoped credential ref
 *   listAuthProfiles/getAuthProfile/
 *   addAuthProfile/removeAuthProfile  — named-profile store CRUD
 *   resolveEndpoint/methodsPresentable/
 *   eligibleProfiles                  — (adapter × route) → endpoint + the
 *                                        profile eligibility predicate
 *   refreshAuthProfileModels(id, ids) — re-sync a mode:"allow" profile's
 *                                        `ids` against a current catalog
 *                                        snapshot (fixes curation drift)
 */

import { defineAuthProvider } from "./define-auth-provider.js"

export { defineAuthProvider }
/** Alias for `defineAuthProvider`, the AIP-70 registry name. */
export const defineAuth = defineAuthProvider
export {
  parseAuthProviderManifest,
  parseAuthProviderManifestRaw,
  type AuthProviderManifest,
} from "./manifest.js"
export {
  registerAuthProvider,
  getAuthProvider,
  listAuthProviders,
  listAuthProviderIds,
} from "./registry.js"
export {
  discoverEndpoints,
  DiscoveryError,
} from "./discover.js"
export { runAuthFlow, type RunFlowOptions } from "./run-flow.js"
export { FLOW_ENGINES } from "./flow-engines/index.js"
export { CeremonyRequiredError } from "./flow-engines/device-code.js"
export {
  readKeychainToken,
  writeKeychainToken,
  deleteKeychainToken,
  resolveAccount,
} from "./token-store.js"
export type { WriteKeychainTokenOptions } from "./token-store.js"
export { KeychainStore } from "./store/keychain-store.js"
export {
  HERMES_CONFIG_KEYS,
  hermesConfigRef,
  hermesHomeDir,
  isLinkedCredentialRef,
  readYamlKeyValue,
} from "./store/linked-ref.js"
export {
  detectLinuxSecretBackend,
  linuxFile,
  linuxFileDir,
  readLinuxToken,
  writeLinuxToken,
  deleteLinuxToken,
} from "./linux-token-store.js"
export type { LinuxSecretBackend, LinuxTokenDeps, SecretToolResult } from "./linux-token-store.js"
export { activeSecretBackend } from "./secret-backend.js"
export type { SecretBackendInfo } from "./secret-backend.js"
export { MemoryStore } from "./store/memory-store.js"
export { FileStore } from "./store/file-store.js"
export { resolveStoreRef } from "./store/resolve-ref.js"
export { profileSlot } from "./store/types.js"
export { SHARED_SLOT_NOTE_MARKER, sharedSlotNote } from "./store/shared-slot-note.js"
export type {
  CredentialStore,
  StoreRef,
  StoredCredential,
} from "./store/types.js"
export { CredentialBroker, type CredentialBrokerOptions } from "./broker.js"
export type {
  AuthMethod,
  AuthProfile,
  ModelCuration,
  CostBudget,
  CostBudgetScope,
  SubaccountPin,
} from "./profile-types.js"
export {
  SUBACCOUNT_KIND_RE,
  SubaccountError,
  findSubaccountProvider,
  getSubaccountProvider,
  listSubaccountProviders,
  migrateLegacySubaccountProfile,
  parseSubaccountPin,
  registerSubaccountProvider,
  unregisterSubaccountProvider,
  type DiscoveredSubaccount,
  type SubaccountAccountRef,
  type SubaccountListing,
  type SubaccountProvider,
  type SubaccountResolution,
} from "./subaccounts.js"
export {
  EXPIRING_WINDOW_MS,
  EXPIRY_SKEW_MS,
  AuthReauthRequiredError,
  deriveAuthState,
  findReauthAdapter,
  isHeadlessHost,
  listReauthAdapters,
  profileAuthStatus,
  reauthCommand,
  reauthHintOf,
  registerReauthAdapter,
  unregisterReauthAdapter,
  type AuthState,
  type HeadlessLoginPlan,
  type LoginFailure,
  type LoginFailureCode,
  type LoginPrompt,
  type ParentAccountInfo,
  type ProfileAuthStatus,
  type ReauthAdapter,
  type ReauthHint,
  type ReauthLoginPlan,
  type ReauthReason,
  type ReauthTarget,
  type StagedLogin,
  type ReauthVerification,
} from "./reauth.js"
export {
  loginEnv,
  LoginOperationError,
  LoginOperations,
  loginOperations,
  resolveReauthTarget,
  type LoginChild,
  type LoginOperationErrorCode,
  type LoginOperationResult,
  type LoginOperationState,
  type LoginOperationView,
  type LoginOperationsDeps,
} from "./login-operation.js"
export {
  authProfilesPath,
  loadAuthProfiles,
  listAuthProfiles,
  getAuthProfile,
  addAuthProfile,
  removeAuthProfile,
  unreadableSlotUsers,
  type AuthProfilesFile,
} from "./profile-store.js"
export {
  createAuthProfile,
  deleteAuthProfile,
  linkAuthProfile,
  rotateAuthProfileCredential,
  setAuthProfileEnabled,
  setAuthProfileModels,
  updateAuthProfile,
  refreshAuthProfileModels,
  validateCreateInput,
  deriveCredentialRef,
  fingerprintCredential,
  credentialIdentity,
  AuthProfileValidationError,
  type CreateAuthProfileInput,
  type CreatedAuthProfile,
  type RotateAuthProfileCredentialInput,
  type DeletedAuthProfile,
  type CredentialIdentity,
  type SlotUser,
  type ProfileProvisionDeps,
  type ValidatedCreateInput,
  type UpdateAuthProfileInput,
  type RefreshAuthProfileModelsResult,
} from "./profile-provision.js"
export {
  resolveEndpoint,
  methodsPresentable,
  eligibleProfiles,
  type AdapterAuthManifest,
} from "./eligibility.js"
export { BUILTIN_AUTH_PROVIDERS } from "./builtins.js"
export {
  authProviderFrontmatterSchema,
  authConfigSchema,
  tokenStoreSpecSchema,
  installConfigSchema,
  type AuthProviderFrontmatter,
} from "./schema.js"
export type {
  AuthProviderDefinition,
  AuthProviderHandle,
  AuthConfig,
  PATAuthConfig,
  ServiceAuthConfig,
  DeviceCodeAuthConfig,
  InstallConfig,
  TokenStoreSpec,
  FlowEngine,
  FlowId,
  FlowResult,
  FlowRunOptions,
  DiscoveredEndpoints,
} from "./types.js"

export const SPEC_NAME = "auth/v1"
export const SPEC_VERSION = "v1"

export {
  checkCodexWorkspacePin,
  codexAuthFilePath,
  describeCodexLogin,
  parseCodexLoginDocument,
  readCodexLogin,
  resolveCodexHome,
  type CodexLoginDescription,
  type CodexLoginInfo,
  type CodexWorkspaceInfo,
} from "./codex-login.js"

export {
  AUTH_RETURN_PAGE_HEADERS,
  escapeHtml,
  renderAuthReturnPage,
  type AuthReturnOutcome,
  type AuthReturnPage,
} from "./return-page.js"
