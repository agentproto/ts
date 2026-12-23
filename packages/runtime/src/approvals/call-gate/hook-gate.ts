/**
 * The `gate` action of hooks.json settles a held prompt from the exit code of a command. hooks.json lives in the
 * workspace, so an agent can write it: it may harden a rule (a failing command refuses), it never lifts one. A passing
 * gate approves only when no written rule has a say over the prompt: while the rules are being read, when they could not
 * be read, or when a rule reserved the request for its responders, the prompt stays held and says why.
 */

import { ruledPermissionOf } from "./ruled-permissions.js"

export interface HookGateIo {
  /** The prompt is still registered (nobody answered it). */
  parked: () => boolean
  answer: (decision: "approve" | "deny") => Promise<unknown>
  say: (line: string) => void
}

/** `harnessGate` is the pending `gateHarnessPrompt` of the same prompt: the rules have spoken when it ends. */
export async function settleHookGate(harnessGate: Promise<void>, toolCallId: string, passed: boolean, io: HookGateIo): Promise<void> {
  await harnessGate.catch(() => undefined)
  if (!io.parked()) return
  if (!passed) {
    await io.answer("deny")
    return
  }
  if (ruledPermissionOf(toolCallId) !== undefined) {
    io.say("[gate] the command passed, but a rule of approvals.rules has a say over this request (or could not be read): it stays held for the people the rule names")
    return
  }
  await io.answer("approve")
}
