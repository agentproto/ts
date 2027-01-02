/**
 * @agentproto/app — declare one or more agents (with their system
 * prompts) and the workflows they run in one TypeScript module, then
 * import them anywhere.
 *
 * A thin umbrella over AIP-42 `defineAgent` + AIP-15 `defineWorkflow`:
 *
 *   - `defineApp({ agents, workflows, attach })` cross-links agents and
 *     workflows (every workflow an agent lists must be bundled, and every
 *     bundled workflow must be listed by some agent), and carries any
 *     other AIP handles you `attach` (AIP-6 company, AIP-25 persona,
 *     AIP-47 role…). Returns a frozen `AppHandle`.
 *   - `handle.toMastraAgents(resolvers)` builds each agent into a Mastra
 *     agent whose `instructions` field is the real system prompt — the
 *     AGENT.md body (via `@agentproto/bridge`).
 *   - `handle.emit(dir)` writes `.agentproto/agents/<id>/AGENT.md` + shared
 *     `.agentproto/workflows/<id>/WORKFLOW.md` manifests under an
 *     agentproto-owned base (not the shared root `.agents/`), plus a root
 *     `.agentproto/APP.md` index (always) and a root `WORKSPACE.md` when the
 *     app has a `workspace`.
 *   - `loadAppHandle(dir)` reads that `APP.md` back — plus every AGENT.md /
 *     WORKFLOW.md / WORKSPACE.md it references — and re-runs `defineApp` so
 *     the attachment invariant re-validates. The inverse of `emit`.
 *
 * An app may declare a home `workspace` (AIP-34 `defineWorkspace`, or a
 * `{ id, name, owner, storage? }` shorthand). Its `owner` is the tenant
 * (guild / user / org) and its `storage` the backing store (defaults to
 * local-fs) — the tenant/local-storage model AIP-34/35 already ship, so
 * app reuses it rather than inventing tenant folders.
 *
 * There is no `systemPrompt` field in AIP: the prompt is the AGENT.md
 * BODY (frontmatter is `.strict()`). So each agent carries an optional
 * `body`; omit it and the prompt composes from persona / boundaries /
 * traits, the way Acme assembles an operator prompt from role + persona.
 *
 * `@mastra/core` is a peer dependency — install it in the host if you
 * call `toMastraAgent(s)`. `emit` has no Mastra dependency.
 */

export const SPEC_NAME = "app/v1" as const

export { defineApp, AppDefinitionError, TOOL_SCOPE_OWNERSHIP_CHECKED_TOOLS } from "./define-app.js"
export { emitApp, renderAgentManifest } from "./emit.js"
export { APP_APPROVAL_CATEGORIES, moduleRoleAccess, moduleRoleRequired } from "./types.js"
export { MODULE_SLOT_ID_RE, MODULE_BUNDLE_PATH_RE, bundledModulePaths } from "./module-slots.js"
export type { AgentManifestLayout, RenderAgentManifestTarget, RenderedAgentManifest } from "./emit.js"
export { loadAppHandle, AppLoadError, resolveAppUIRoot, peekAppUi, workspaceFromMarkdownText } from "./load-app.js"
export type { AppUiPeek } from "./load-app.js"
export { loadAppBundledTools, loadBundledTool, type LoadedBundledTool } from "./load-app-tools.js"
export {
  checkExposedTools,
  exposedToolName,
  parseExposedResources,
  parseExposedTools,
  resolveExposedTools,
  validateExposedToolsAgainstBundle,
  EXPOSED_TOOL_ACCESS,
  EXPOSED_TOOL_NAME_MAX,
  EXPOSED_TOOL_DESCRIPTION_MAX,
} from "./exposed-tools.js"
export type {
  ExposedToolBundledTool,
  ExposedToolReservedNames,
  RefusedExposedTool,
  ResolvedExposedTool,
} from "./exposed-tools.js"
export {
  parseServiceList,
  parseRequiredApps,
  DEFAULT_SERVICE_IDLE_STOP_MS,
  DEFAULT_SERVICE_START_TIMEOUT_MS,
} from "./manifest-fields.js"
export { isSafeAppRelativePath, APP_RELATIVE_FILE_PATTERN } from "./app-config.js"
export type { ServiceListResult } from "./manifest-fields.js"
export {
  packApp,
  unpackApp,
  aggregateSha256,
  collectFiles,
  isManifest,
  safeId,
  AGENTAPP_FORMAT,
  AgentAppPackError,
  RELEASE_DEFAULT_EXCLUDE,
  RELEASE_FORBIDDEN_PATHS,
  readDenyRules,
  findPackDenyViolations,
  assertNoPackDenyViolations,
  globToRegExp,
  readPackageRules,
} from "./pack.js"
export type { AgentAppManifest, BundleFile, AgentAppPackErrorCode, AppPackageRules, PackDenyRules, PackDenyViolation } from "./pack.js"
export { refKey, stripOwner } from "./refs.js"
export { isSafeRelativeIconPath } from "./ui-install.js"

export {
  APP_INSTALL_NOTICE_EN,
  APP_INSTALL_NOTICE_FR,
  formatInstallNotice,
  formatInstallSourceLine,
} from "./install-notice.js"
export type { InstallSourceKind } from "./install-notice.js"
export { boundariesError, HOST_READ_PATH_RE, HOST_READS_MAX } from "./boundaries.js"
export {
  DEFAULT_DATA_DICTIONARY_PATH,
  APP_DATA_DURABILITIES,
  APP_DATA_ENFORCEMENTS,
  dataDefinitionError,
  dataDictionaryPath,
  dataEnforcement,
  parseDataDictionary,
  normalizeDataEntryPath,
  dataTopLevelName,
  dataDictionaryEntryFor,
} from "./data-definition.js"
export type {
  AppDataDurability,
  AppDataEnforcement,
  AppDataEntry,
  AppDataDictionary,
  ParseDataDictionaryResult,
} from "./data-definition.js"
export {
  APP_DATA_DIR_ENV,
  scanDataDirEnvUsage,
  dataDirEnvWarning,
} from "./data-dir-env-usage.js"
export type { DataDirEnvUsage } from "./data-dir-env-usage.js"
export { isRelease, versionAtLeast, versionSatisfies } from "./version-range.js"
export type {
  AppDefinition,
  AppExposedTool,
  AppExposedToolAccess,
  AppHandle,
  AgentEntry,
  DoctypeHandle,
  WorkspaceShorthand,
  WorkspaceInput,
  AppUiDefinition,
  AppCrossAppDeclaration,
  AppUiRemote,
  AppUiBuildConfig,
  AppUiInstall,
  AppUiInstallIcon,
  AppAccess,
  OpenAIAppUiExtension,
  OpenAIEntrypoint,
  OpenAIIcon,
  AppArtifactSurface,
  AppSkillSurface,
  AppArtifactDecl,
  AppDevLaunchConfig,
  AppBoundariesDefinition,
  AppDataDefinition,
  AppConfigDefinition,
  AppDevDefinition,
  AppRoutineDecl,
  AppApprovalCategory,
  AppApprovalsDecl,
  AppEventDecl,
  AppEventUrgency,
  AppService,
  AppServiceExpose,
  AppServiceActivation,
  AppSetupStep,
  AppSetupStepBase,
  AppSetupCmdStep,
  AppSetupPromptStep,
  AppSetupChoiceStep,
  AppSetupAuthProfileStep,
  AppSetupPairingStep,
  AppSetupOauthStep,
  AppSetupExternalStep,
  AppSetupCheckStep,
  AppSetupVendorStep,
  AppSetupCheck,
  AppSetupWhen,
  AppSetupSkipIf,
  AppSetupPersist,
  AppSetupOption,
  AppPlacement,
  AppRequirements,
  AppRequirement,
  AppRequirementEntry,
  AppModuleSlot,
  AppModuleSlotRole,
  AppModuleBinding,
  AppExposes,
  AppAccepts,
  ToMastraAgentOptions,
  EmittedApp,
} from "./types.js"

export type { AppDataBind, AppDeclaredType } from "./data-bindings.js"
