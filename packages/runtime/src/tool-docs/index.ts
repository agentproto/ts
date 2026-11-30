/**
 * Tool family docs. Pure data, exported as `@agentproto/runtime/tool-docs`.
 * A tool is documented here, or listed in `LEGACY_UNDOCUMENTED_TOOLS`, never both.
 */
import { desktopToolDoc } from "./desktop.js"
import { devicesToolDoc } from "./devices.js"
import { joinTokensToolDoc } from "./join-tokens.js"
import { pairingToolDoc } from "./pairing.js"
import { reviewToolDoc } from "./review.js"
import type { ToolFamilyDoc } from "./types.js"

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
  desktopToolDoc,
  devicesToolDoc,
  joinTokensToolDoc,
  pairingToolDoc,
  reviewToolDoc,
]
