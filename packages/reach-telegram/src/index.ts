/**
 * @agentproto/reach-telegram — the telegram REACH adapter package.
 *
 * The Telegram implementations that used to live inside the daemon's runtime:
 * the approval card bridge, the pending-permission bridge, and the Telegram
 * card text and upload choices built on `@agentproto/reach`'s shared
 * attachment resolver. The host wires them behind the seams in `host.ts`;
 * the engine, not an adapter, decides — a tap only counts because the
 * `telegram` channel is declared on the approval.
 */

export {
  createApprovalTelegramBridge,
  type AnnounceOptions,
  type ApprovalTelegramBridge,
  type ApprovalTelegramBridgeOptions,
  type ApprovalTelegramAnnounceResult,
  type ApprovalTelegramAnnounceSkip,
} from "./approval-bridge.js"
export {
  createPermissionTelegramBridge,
  DEAD_CARD_ANSWER,
  type PermissionCardStore,
  type PermissionTelegramBridge,
  type PermissionTelegramBridgeOptions,
  type PermissionTapAnswer,
  type PermissionTelegramAnnounceResult,
  type StoredPermissionCard,
  DEFAULT_BRIDGED_TOOLS,
} from "./permission-bridge.js"
export { attachmentKind, MAX_PHOTO_BYTES } from "./attachments.js"
export { APPROVAL_CHANNEL, ADAPTER_ID } from "./host.js"
export {
  createTelegramConnectDescriptor,
  TELEGRAM_CONNECT_KIND,
  type TelegramConnectDescriptorOptions,
} from "./connect.js"
