/**
 * `@agentproto/runtime/access`: the access registry, its reader, its writer and its decision.
 *
 * The writer's guards say what may be written, not who may write it: whoever
 * calls it (`withAccessLock`) must first hold the operator's proof, as
 * `agentproto access` does.
 */

export { decide, explain, type AccessDecision, type AccessRequest } from "./decide.js"
export { CHANNELS, HUMAN_ACTS_THROUGH, MACHINE_SUBJECT, OWNER_ROLE, personIds, unevaluatedParts } from "./evaluated.js"
export type { AccessRegistry, Binding, Identity, Person } from "./format.js"
export { resolveIdentity, type ProvedIdentity } from "./identity.js"
export { EMPTY_REGISTRY, keepsAnOwner, ownsHostForGood } from "./guards.js"
export { accessJournalPath, readAccessJournal, type AccessJournalEntry } from "./journal.js"
export { accessRegistryCopyPath, accessRegistryPath, readAccessRegistry, type RegistryRead } from "./read.js"
export { protectedPathSpellings } from "./protected-files.js"
export { decodeResource, encodeResource, type ResourceRef } from "./resource-path.js"
export { SPEAK_PERMISSION, speak, speakPath, type SpeakAnswer, type SpeakReason, type SpeakRecords, type SpeakRequest } from "./speak.js"
export {
  SPEAK_ACTS,
  isOwnerConsent,
  notTheOperator,
  ownerConsent,
  speakCard,
  speakCardId,
  writeSpeak,
  type OwnerConsent,
  type SpeakAct,
  type SpeakCard,
  type SpeakPlan,
  type SpeakPlanRequest,
  type TerminalProof,
  type WriteSpeakOptions,
} from "./speak-act.js"
export { readTelegramDoorSwitch, telegramDoorSwitch, type DoorState, type DoorSwitch } from "../apps/owner-opening/access-door.js"
export { previewTelegramDoor } from "../apps/owner-opening/door-preview.js"
export { readOwnerOpeningSetting } from "../apps/owner-opening/settings.js"
export {
  AccessWriteError,
  accessDrift,
  accessRegistryDigest,
  accessWasWritten,
  inspectAccessDrift,
  inspectAccessRepair,
  type AcceptedDrift,
  planAccessChange,
  withAccessLock,
  type AccessAct,
  type AccessRepairState,
  type AccessWritten,
  type LockedAccess,
  type RegistryChange,
} from "./write.js"
