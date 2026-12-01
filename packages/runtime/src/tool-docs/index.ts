/**
 * Tool family docs. Pure data, exported as `@agentproto/runtime/tool-docs`.
 * A tool is documented here, or listed in `LEGACY_UNDOCUMENTED_TOOLS`, never both.
 */
import { accountHealthToolDoc } from "./account-health.js"
import { accountSlotsToolDoc } from "./account-slots.js"
import { branchGcToolDoc } from "./branch-gc.js"
import { approvalsToolDoc } from "./approvals.js"
import { desktopToolDoc } from "./desktop.js"
import { devicesToolDoc } from "./devices.js"
import { joinTokensToolDoc } from "./join-tokens.js"
import { memoryToolDoc } from "./memory.js"
import { pairingToolDoc } from "./pairing.js"
import { maintainToolDoc } from "./maintain.js"
import { prToolDoc } from "./pr.js"
import { quotaToolDoc } from "./quota.js"
import { reviewToolDoc } from "./review.js"
import { sentinelToolDoc } from "./sentinel.js"
import { commandsToolDoc } from "./commands.js"
import { cronToolDoc } from "./cron.js"
import { routinesToolDoc } from "./routines.js"
import { terminalsToolDoc } from "./terminals.js"
import { workflowsToolDoc } from "./workflows.js"
import type { ToolFamilyDoc } from "./types.js"
import { worktreeToolDoc } from "./worktree.js"

export { LEGACY_UNDOCUMENTED_TOOLS } from "./legacy.js"
export { isDeprecatedDescription, missingKeys } from "./check-helpers.js"
export { defineToolFamilyDoc } from "./types.js"
export type {
  CliCommandDoc,
  ToolDoc,
  ToolEffect,
  ToolExample,
  ToolFamilyDoc,
  ToolHumanGate,
} from "./types.js"

export const TOOL_FAMILY_DOCS: readonly ToolFamilyDoc[] = [
  accountHealthToolDoc,
  accountSlotsToolDoc,
  branchGcToolDoc,
  approvalsToolDoc,
  desktopToolDoc,
  devicesToolDoc,
  joinTokensToolDoc,
  maintainToolDoc,
  memoryToolDoc,
  pairingToolDoc,
  prToolDoc,
  quotaToolDoc,
  reviewToolDoc,
  sentinelToolDoc,
  worktreeToolDoc,
  workflowsToolDoc,
  cronToolDoc,
  routinesToolDoc,
  commandsToolDoc,
  terminalsToolDoc,
]
