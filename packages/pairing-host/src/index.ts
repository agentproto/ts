export {
  createPairingRegistry,
  readPairingsSnapshot,
  PAIRINGS_VERSION,
  PAIRING_REVOKED_CODE,
  type PairingRegistry,
  type RevokeOptions,
  type PairingHostRegistry,
  type PairingRegistryDeps,
  type PairingRecord,
  type RevokedPairingRecord,
  type PairingChannelContext,
  type PairingChannelHandle,
  type PairingChannelMode,
  pairingCode,
  type PendingDecisionResult,
  type PendingPairing,
  type CreatedOffer,
  type CreateOfferInput,
  type LocalDeviceCredential,
} from "./pairing-registry.js"
export { createReconnectLogGate, type ReconnectLogGate } from "./reconnect-log-gate.js"
export {
  dialRendezvous,
  RendezvousDialTimeoutError,
  type DialRendezvousOptions,
} from "./dial.js"
export { serveLoopbackHttp, type ServeLoopbackHttpOptions } from "./loopback-http.js"
export type { HostGrant } from "./host-grant.js"
