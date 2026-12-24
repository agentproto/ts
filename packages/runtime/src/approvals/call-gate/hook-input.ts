/**
 * The call a `hooks.json` rule is read against, built the one way: the session's agent-prompt seam and the release of a held question both use it,
 * so the same call meets the same rules in both.
 */

import type { HookDecideInput } from "../../config/hooks-config.js"
import { extractCommandArgs } from "../../tools/tool-call-record.js"
import { promptName } from "./harness.js"

export function hookCallOf(evt: {
  toolName?: string | undefined
  resolvedToolName?: string | undefined
  declaredToolName?: string | undefined
  rawInput?: unknown
}): { input: HookDecideInput; declared: (string | undefined)[] | undefined } {
  const { command, args } = extractCommandArgs(evt.rawInput)
  return {
    input: { tool: evt.resolvedToolName ?? evt.toolName ?? "", command, args },
    declared: evt.resolvedToolName === undefined ? [evt.declaredToolName, promptName(evt).toolName] : undefined,
  }
}
