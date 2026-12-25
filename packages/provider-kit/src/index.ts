/**
 * @agentproto/provider-kit — public surface.
 *
 * Generic provider/backend catalog, status, creds, setup-ledger, list/resolve,
 * MCP tool, and CLI wizard primitives shared by the agent-CLI, browser,
 * tunnel, and eval-reporter families. The kit owns the skeleton; each family
 * supplies its own `TInfo` descriptor and `THandle` (extends `AdapterHandle`).
 */

// types
export type {
  AdapterStatus,
  AdapterCatalogEntry,
  AdapterCatalog,
  AdapterEntry,
  AdapterHandle,
  SetupLedgerRecord,
  SetupLedgerStep,
  SetupStepStatus,
  AdapterResolver,
  AdapterLister,
} from "./types.js"

// creds
export { makeCredsStore } from "./creds-store.js"
export type { CredsStore, MakeCredsStoreOpts } from "./creds-store.js"

// ledger
export { makeSetupLedger } from "./ledger.js"
export type { SetupLedger, MakeSetupLedgerOpts } from "./ledger.js"

// status
export { computeStatus } from "./status.js"
export type { ComputeStatusOpts } from "./status.js"

// list / resolve
export { makeAdapterResolver, makeAdapterLister } from "./list-resolve.js"
export type {
  MakeAdapterResolverOpts,
  MakeAdapterListerOpts,
} from "./list-resolve.js"

// MCP tools
export { makeListTool, makeSetupTool } from "./mcp-tools.js"
export type { SetupField, MakeListToolOpts, MakeSetupToolOpts } from "./mcp-tools.js"

// discovery (shared node_modules walker)
export {
  adapterSlugFromDirEntry,
  collectAgentprotoNamespaceRoots,
  discoverAdapterPackages,
  isHarnessPackageName,
} from "./discover.js"
export type { DiscoveredAdapter } from "./discover.js"

// harness capability discovery
export { deriveDeclaredCapabilities, discoverCapabilities } from "./capability.js"
export type {
  HarnessCapabilities,
  AuthStore,
  CredSource,
  ProviderCapability,
  ModelDiscovery,
  EndpointCompat,
  ApplicationContract,
  HarnessManifestView,
  DiscoverCtx,
  CapabilityStrategy,
  HookCapabilityView,
} from "./capability.js"

// wizard
export { makeAdapterWizard } from "./wizard.js"
export type {
  AdapterWizardStep,
  AdapterWizard,
  MakeAdapterWizardOpts,
  WizardRunOpts,
  WizardStepResult,
} from "./wizard.js"

// family factory + env / in-memory stores
export { makeProviderFamily } from "./family.js"
export type {
  FamilyCreds,
  FamilyHandle,
  FamilyLoadContext,
  FamilyToolSpec,
  MakeProviderFamilyOpts,
  ProviderFamily,
  RegisterFamilyToolsOpts,
} from "./family.js"
export {
  makeEnvCredsStore,
  makeMemoryCredsStore,
  makeMemorySetupLedger,
} from "./memory-stores.js"
export type { MakeEnvCredsStoreOpts } from "./memory-stores.js"

// dynamic import + node:sqlite helpers
export { loadModule } from "./load-module.js"
export { openSqlite } from "./sqlite.js"
export type { SqliteDb, SqliteStatement, OpenSqliteOptions } from "./sqlite.js"
