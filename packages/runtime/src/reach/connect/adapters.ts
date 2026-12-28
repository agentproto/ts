/**
 * Composition point for REACH connection descriptors. Every named provider
 * descriptor is registered here and nowhere else; the orchestrator and HTTP
 * route see only the generic `ConnectDescriptor` contract.
 */

import type { ConnectDescriptor } from "@agentproto/reach"
import { createTelegramConnectDescriptor, TELEGRAM_CONNECT_KIND } from "@agentproto/reach-telegram"

export interface DefaultReachConnectDescriptorOptions {
  fetchImpl?: typeof fetch
  /** A prepared descriptor at the registration seam (tests, composition). */
  telegram?: ConnectDescriptor
}

export function createDefaultReachConnectDescriptors(
  opts: DefaultReachConnectDescriptorOptions = {},
): Map<string, ConnectDescriptor> {
  const descriptors = new Map<string, ConnectDescriptor>()
  const telegram =
    opts.telegram ??
    createTelegramConnectDescriptor(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {})
  descriptors.set(TELEGRAM_CONNECT_KIND, telegram)
  return descriptors
}
