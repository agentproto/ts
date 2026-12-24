/**
 * The `gate` action of hooks.json settles a held prompt from the exit code of a command. hooks.json lives in the
 * workspace, so an agent can write it: it may harden a rule (a failing command refuses, even where a rule allows), it
 * never lifts one. The command and the rules run side by side, so the prompt's check waits for the command before it
 * grants anything (`awaitHookGate`), and a passing command approves only a prompt no written rule has a say over: while
 * the rules are being read, when they could not be read, or when a rule reserved the request for its responders, the
 * prompt stays held and says why.
 */

import { ruledPermissionOf } from "./ruled-permissions.js"

export interface HookGateIo {
  /** The prompt is still registered (nobody answered it). */
  parked: () => boolean
  answer: (decision: "approve" | "deny") => Promise<unknown>
  say: (line: string) => void
}

/** The command's own limit when its `gate` sets none (`orchestration/supervisor.ts` runs it with `gate.timeoutMs ?? 60_000`), and the margin after it. */
export const DEFAULT_GATE_TIMEOUT_MS = 60_000
const MARGIN_MS = 30_000
/** A command that never reports within its own limit and the margin is a command that failed. */
const waiting = new Map<string, { promise: Promise<boolean>; settle: (passed: boolean) => void; waitMs: number }>()

/** Announce a command that will settle this prompt, with the limit its `gate` gives it. Returns `true`, so it can sit in the prompt's description. */
export function expectHookGate(toolCallId: string | undefined, timeoutMs?: number): boolean {
  if (toolCallId === undefined) return false
  let settle: (passed: boolean) => void = () => {}
  const promise = new Promise<boolean>(resolve => { settle = resolve })
  waiting.set(toolCallId, { promise, settle, waitMs: (timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS) + MARGIN_MS })
  return true
}

/** The command's outcome for this prompt. Fails closed: no report in time, or none expected, is a failure. */
export async function awaitHookGate(toolCallId: string): Promise<boolean> {
  const entry = waiting.get(toolCallId)
  if (entry === undefined) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), entry.waitMs); timer.unref?.() })
  try {
    return await Promise.race([entry.promise, late])
  } finally {
    clearTimeout(timer)
  }
}

/** `harnessGate` is the pending `gateHarnessPrompt` of the same prompt: the rules have spoken when it ends. */
export async function settleHookGate(harnessGate: Promise<unknown>, toolCallId: string, passed: boolean, io: HookGateIo): Promise<void> {
  waiting.get(toolCallId)?.settle(passed)
  await harnessGate.catch(() => undefined)
  waiting.delete(toolCallId)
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
