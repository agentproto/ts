/** `@agentproto/runtime/access`: the access registry, its reader, its writer and its decision. */

export { decide, explain, type AccessDecision, type AccessRequest } from "./decide.js"
export { CHANNELS, HUMAN_ACTS_THROUGH, MACHINE_SUBJECT, OWNER_ROLE, personIds, unevaluatedParts } from "./evaluated.js"
export type { AccessRegistry, Binding, Identity, Person } from "./format.js"
export { resolveIdentity, type ProvedIdentity } from "./identity.js"
export { EMPTY_REGISTRY, keepsAnOwner } from "./guards.js"
export { accessJournalPath, readAccessJournal, type AccessJournalEntry } from "./journal.js"
export { accessRegistryCopyPath, accessRegistryPath, readAccessRegistry, type RegistryRead } from "./read.js"
export { decodeResource, encodeResource, type ResourceRef } from "./resource-path.js"
export {
  AccessWriteError,
  inspectAccessRepair,
  nextAccessRevision,
  planAccessChange,
  withAccessLock,
  type AccessAct,
  type AccessRepairState,
  type AccessWritten,
  type LockedAccess,
  type RegistryChange,
} from "./write.js"
