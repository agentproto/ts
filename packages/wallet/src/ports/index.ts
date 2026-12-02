/**
 * @agentproto/wallet/ports — runtime ports injected by the host.
 *
 * The kit is pure: it never touches storage, a network socket, or a payment
 * rail directly, and it does not say where anything is stored. Each host
 * implements the ports over its own persistence and settlement, and supplies
 * them at construction; `@agentproto/billing/reference` is an in-memory
 * implementation of the storage and state ports, and
 * `@agentproto/billing/contract-tests` is the suite a host's implementation
 * runs to prove it keeps the contract.
 */

export type { ClockPort } from "./clock.port.js"
export { systemClock } from "./clock.port.js"
export type { StoragePort } from "./storage.port.js"
export type { RatePort } from "./rate.port.js"
export type {
  SettlementPort,
  SettlementResult,
} from "./settlement.port.js"
