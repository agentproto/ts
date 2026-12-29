/**
 * @agentproto/accounts: the account engine behind ports.
 *
 * Slots, health (a circuit breaker per account), model allow-lists, pins and the clock are ports;
 * the engine holds the rules. In-memory implementations ship in the package; the daemon and a
 * server bring their own adapters.
 */
export {
  ACCOUNT_PLANES,
  ACCOUNT_USES,
  COST_BASES,
  accountAllows,
  accountFieldsSchema,
  accountProblems,
  normalizeAccountFields,
} from "./account.js"
export type {
  AccountFields,
  AccountPlane,
  AccountUse,
  CostBasis,
  NormalizedAccountFields,
} from "./account.js"
export type {
  AccountProfile,
  AccountSlotTarget,
  AccountSlots,
  Clock,
  HealthStore,
  ModelAllowlist,
  PinStore,
  ProfileSource,
  SlotSource,
} from "./ports.js"
export {
  ACCOUNT_BACKOFF_MS,
  ACCOUNT_UNTIL_BASES,
  MAX_ACCOUNT_UNTIL_MS,
  accountHealthEntrySchema,
  accountHealthFileSchema,
  backoffMsForStrikes,
  createHealthEngine,
  emptyHealthFile,
  isAccountClosed,
  isPerAddressCapMessage,
  parseExhaustionUntil,
  projectHealth,
  reconcileHealthFromQuota,
} from "./health.js"
export type {
  AccountHealthEntry,
  AccountHealthFile,
  AccountHealthStore,
  AccountHealthView,
  AccountUntilBasis,
  MarkExhaustedInput,
  QuotaWindowFigure,
} from "./health.js"
export { ACCOUNT_STATUSES, accountState, accountStateChanged } from "./state.js"
export type { AccountLogin, AccountLoginProblem, AccountState, AccountStatus } from "./state.js"
export {
  ACCOUNT_SLOT_NAME_RE,
  AccountSlotError,
  AccountSlotExhaustedError,
  SLOT_REF_PREFIX,
  isSlotRef,
  resolveSlot,
  slotMembers,
  slotNameOf,
  slotRef,
} from "./slots.js"
export type { AccountSlotErrorCode, ResolveSlotDeps, ResolvedProfileRef } from "./slots.js"
export {
  ManualClock,
  MemoryHealthStore,
  MemoryPinStore,
  MemoryProfileSource,
  MemorySlotSource,
  memoryAllowlist,
  systemClock,
} from "./memory.js"
export {
  AllAccountsRestingError,
  DEFAULT_SWITCH,
  NoEligibleAccountError,
  chooseAccount,
  decideSwitch,
  rankAccounts,
  rendezvousScore,
} from "./choose.js"
export type {
  Choice,
  ChooseInput,
  PinOutcome,
  SwitchDecision,
  SwitchInput,
} from "./choose.js"
