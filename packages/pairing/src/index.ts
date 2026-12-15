export const SPEC_NAME = "pairing/v1" as const

/**
 * @agentproto/pairing — the browser side of agentproto E2E daemon pairing.
 *
 *   inspectOffer(url)            parse/validate an offer, no network
 *   pairFromOffer(url, opts)     handshake → { daemon, confirm(), cancel() }
 *   connect(credential, opts)    → TunnelClient { fetch, state, onStateChange… }
 *   createIndexedDbCredentialStore() / createMemoryCredentialStore()
 *
 * Browser-safe: built only on `@agentproto/secrets/pairing/browser` and
 * `@agentproto/acp/tunnel/browser` (WebCrypto, the WHATWG WebSocket, fetch
 * types, IndexedDB). Nothing reachable imports a `node:` builtin or touches
 * `Buffer`/`process` — `src/__tests__/browser-entry.test.ts` bundles this entry
 * for the browser and runs it in a VM with only web globals. It runs in a
 * window, a worker, or a service worker.
 */

export {
  createIndexedDbCloseJournal,
  createMemoryCloseJournal,
  type CloseJournal,
  type CloseJournalState,
} from "./close-journal.js"
export { connect, type ConnectOptions, type ConnectionState, type StateChange, type TunnelClient } from "./client.js"
export {
  inspectOffer,
  pairFromOffer,
  type OfferInfo,
  type PairFromOfferOptions,
  type PairedDaemon,
  type PendingPairing,
} from "./pair.js"
export {
  createIndexedDbCredentialStore,
  createMemoryCredentialStore,
  type CredentialStore,
  type IndexedDbCredentialStoreOptions,
  type PairCredential,
} from "./credential.js"
export {
  createIndexedDbPendingPairingStore,
  createMemoryPendingPairingStore,
  isPendingPairingRecord,
  type IndexedDbPendingPairingStoreOptions,
  type PendingPairingRecord,
  type PendingPairingStore,
} from "./pending.js"
export {
  recoverPairing,
  generateRecoverySecret,
  combineRecoveryStores,
  createIndexedDbRecoveryStore,
  createMemoryRecoveryStore,
  isRecoveryRecord,
  type RecoverOptions,
  type RecoveryRecord,
  type RecoveryStore,
} from "./recovery.js"
export { TunnelClientError, type TunnelClientErrorCode } from "./errors.js"
/** The short code both screens show while a pairing waits for the operator's
 *  confirmation (AIP-59 §3.7). */
export function pairingCode(fingerprint: string): string {
  return fingerprint.slice(0, 8)
}
export { PAIRING_REVOKED_CODE, type ChannelTimeouts, type WebSocketConstructor } from "./channel.js"
export {
  encodeOfferWebUrl,
  expectedPairHost,
  resolvePairPageUrl,
  PAIR_PAGE_FP_PLACEHOLDER,
  PAIR_WEB_URL_TEMPLATE_CLOUD,
  DEFAULT_PAIR_PAGE,
} from "@agentproto/secrets/pairing/browser"
