/**
 * Drive share relay: the official Google Drive `share_file` call that the
 * service answers with `input_required`. The daemon shows the act and the
 * service's question to the daemon owner on Telegram, and only that owner's
 * one-off decision releases the single continuation POST.
 *
 * Nothing here is persisted. The opaque `requestState` stays in the stack of the
 * call that received it: it never reaches an approval record, a preview, a log
 * or an error, and no continuation is ever looked up by it. No upstream error
 * text reaches the caller: every message below is written by the daemon.
 */

import { randomUUID } from "node:crypto"
import type { ApprovalsEngine } from "../approvals/engine.js"
import type { OwnerProof } from "../approvals/request-intake/owner.js"
import { newOperationId } from "../approvals/request-intake/index.js"
import type { ImportedMcpEntry } from "./imports.js"
import type { ProxyCallOutcome } from "./proxy.js"
import { createDriveModernClient, type DriveContinuationResponse, type DriveModernClient } from "./modern/drive-client.js"
import {
  DRIVE_SHARE_ENDPOINT,
  DRIVE_SHARE_TOOL,
  buildContinuationResponse,
  decodeDriveShareForm,
  driveShareArgsHash,
  importFingerprintOf,
  isOfficialDriveShareTarget,
  renderDriveShareAct,
  validateDriveShareArgs,
  type DriveShareArgs,
  type DriveShareAuthority,
  type DriveShareBinding,
  type DriveShareRecheck,
} from "./modern/drive-share.js"

export const MCP_INPUT_REQUIRED_KIND = "mcp-input-required"

const LOCAL_TEN_MIN_MS = 10 * 60 * 1000
const MAX_REGISTRY = 1000
/** Telegram's limit for one message, in UTF-16 units. */
const TELEGRAM_TEXT_LIMIT = 4096

const UNKNOWN_ADVICE = "check with the person before a further action"
const RECONNECTED_MESSAGE = "the account of this import was connected again while the service question was open; nothing was sent"

/** Why a call stopped being usable. */
export type DriveShareInterrupt = "reconnected" | "invalidated" | "closed" | "requester" | "deadline"

/** What the current rules say about this exact call, read without asking, consuming or journaling. */
export interface DriveShareAuthorityNow {
  allow: boolean
  wouldAsk: boolean
  fingerprint: string
}

export interface DriveShareRelayDeps {
  approvals: Pick<ApprovalsEngine, "request" | "consume" | "cancel" | "get">
  /** The current entry for an import id. */
  getEntry: (importId: string) => Promise<ImportedMcpEntry | undefined>
  /** The declared owner, present only when that owner can answer on a Telegram card. */
  getOwner: () => Promise<{ ownerHumanIds: string[]; ownerProof?: OwnerProof | undefined }>
  getBinding: () => Promise<DriveShareBinding | undefined>
  resolveAuthority: (
    authority: Pick<DriveShareAuthority, "callerSessionId">,
    entry: ImportedMcpEntry,
    calledAs: string,
  ) => Promise<DriveShareAuthorityNow>
  /** `serverOrigin` of the stored OAuth login; undefined when it cannot be verified. */
  getOAuthOrigin: (entry: ImportedMcpEntry) => Promise<string | undefined>
  /** A fresh bearer access token for the import. */
  getAccessToken: (entry: ImportedMcpEntry) => Promise<string>
  /** Endpoint override for tests; defaults to the official Drive endpoint. */
  endpoint?: string
  /** Client factory override for tests. */
  createClient?: typeof createDriveModernClient
  now?: () => number
}

export interface DriveShareCall {
  alias: string
  entry: ImportedMcpEntry
  toolName: string
  args: unknown
  context?: { callerSessionId?: string; ownerOpening?: string; signal?: AbortSignal }
  /** The detached job's signal, when the call runs inside one. */
  detachSignal?: AbortSignal | undefined
  /** The caller's own access check, redone right before each POST. */
  recheck?: (() => Promise<void>) | undefined
  /** The end of the call, when a timeout is configured for it. */
  callTimeoutMs?: number | undefined
}

/** A held reservation, then an open continuation. Owned by the call that created it. */
interface Slot {
  readonly importId: string
  readonly controller: AbortController
  approvalId?: string
  callerSessionId: string
  consumed: boolean
}

function closed(message: string): ProxyCallOutcome {
  return { ok: false, error: message, answered: true, effect: "closed" }
}

function unknown(message: string): ProxyCallOutcome {
  return { ok: false, error: `${message}; ${UNKNOWN_ADVICE}\n\neffect: "unknown"`, answered: true, effect: "unknown" }
}

function interrupted(signal: AbortSignal, tail: string): ProxyCallOutcome {
  const why = signal.reason as DriveShareInterrupt
  if (why === "reconnected") return closed(RECONNECTED_MESSAGE)
  if (why === "deadline") return closed(`the share approval expired; ${tail}`)
  return closed(`the share approval was cancelled; ${tail}`)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}

function isErrorResult(result: unknown): boolean {
  return (result as { isError?: unknown } | null)?.isError === true
}

export class DriveShareRelay {
  private readonly slots = new Map<string, Slot>()
  private readonly now: () => number

  constructor(private readonly deps: DriveShareRelayDeps) {
    this.now = deps.now ?? Date.now
  }

  /** In-memory signal emitted at the end of every successful login of that import. Synchronous. */
  onImportReconnected(importId: string): void {
    this.interrupt("reconnected", importId)
  }

  /** The import was removed or its connection changed shape. */
  onImportInvalidated(importId: string): void {
    this.interrupt("invalidated", importId)
  }

  /** The registry closes: nothing may be sent any more. */
  close(): void {
    this.interrupt("closed")
  }

  private interrupt(why: DriveShareInterrupt, importId?: string): void {
    for (const slot of this.slots.values()) {
      if (importId === undefined || slot.importId === importId) slot.controller.abort(why)
    }
  }

  /** Withdraw a card that has not been used. The engine writes the transition before its first await. */
  private withdraw(slot: Slot, why: string): void {
    if (slot.approvalId === undefined || slot.consumed) return
    if (this.deps.approvals.get(slot.approvalId)?.status !== "pending") return
    void this.deps.approvals
      .cancel(slot.approvalId, { sessionId: slot.callerSessionId }, { reason: why })
      .catch(() => {})
  }

  /** `undefined` when the call is not a share on the bound official import. */
  async maybeHandle(call: DriveShareCall): Promise<ProxyCallOutcome | undefined> {
    const binding = await this.deps.getBinding()
    if (!binding || call.toolName !== DRIVE_SHARE_TOOL || !isOfficialDriveShareTarget(binding, call.entry)) return undefined

    const callerSessionId = call.context?.callerSessionId
    if (!callerSessionId) {
      return closed("share_file on the official Google Drive import requires an attested requesting session; nothing was sent.")
    }
    if (call.context?.ownerOpening) {
      return closed("share_file on the official Google Drive import cannot be started from an owner opening; nothing was sent.")
    }
    const owner = await this.deps.getOwner()
    if (!owner.ownerProof || owner.ownerHumanIds.length !== 1) {
      return closed("the Drive share relay requires exactly one declared daemon owner who can answer on Telegram; nothing was sent.")
    }
    const validated = validateDriveShareArgs(call.args)
    if (!validated.ok) return closed(`${validated.message}; nothing was sent.`)

    // Capacity check and reservation with no await between them: nothing held is ever evicted.
    if (this.slots.size >= MAX_REGISTRY) return closed("the Drive share relay is full; nothing was sent.")
    const id = randomUUID()
    const slot: Slot = { importId: call.entry.id, controller: new AbortController(), callerSessionId, consumed: false }
    this.slots.set(id, slot)

    const signal = slot.controller.signal
    const onInterrupt = () => this.withdraw(slot, String(signal.reason))
    signal.addEventListener("abort", onInterrupt, { once: true })
    const requesters = [call.context?.signal, call.detachSignal].filter((s): s is AbortSignal => s !== undefined)
    const onRequester = () => slot.controller.abort("requester" satisfies DriveShareInterrupt)
    for (const s of requesters) {
      if (s.aborted) onRequester()
      else s.addEventListener("abort", onRequester, { once: true })
    }
    const lifetime = Math.min(LOCAL_TEN_MIN_MS, call.callTimeoutMs ?? LOCAL_TEN_MIN_MS)
    const deadline = this.now() + lifetime
    const timer = setTimeout(() => slot.controller.abort("deadline" satisfies DriveShareInterrupt), lifetime)
    timer.unref?.()

    let client: DriveModernClient | undefined
    try {
      return await this.run(call, binding, validated.args, slot, deadline, made => { client = made })
    } catch {
      if (slot.consumed) return unknown("the confirmation response may or may not have been applied")
      if (signal.aborted) return interrupted(signal, "nothing was sent.")
      return closed("the share relay could not verify or complete the attempt; no confirmation response was sent.")
    } finally {
      clearTimeout(timer)
      for (const s of requesters) s.removeEventListener("abort", onRequester)
      signal.removeEventListener("abort", onInterrupt)
      this.withdraw(slot, "superseded")
      this.slots.delete(id)
      await client?.close().catch(() => {})
    }
  }

  private async run(
    call: DriveShareCall,
    binding: DriveShareBinding,
    args: DriveShareArgs,
    slot: Slot,
    deadline: number,
    hold: (client: DriveModernClient) => void,
  ): Promise<ProxyCallOutcome> {
    const { entry, alias } = call
    const { callerSessionId } = slot
    const signal = slot.controller.signal

    const initial = await this.deps.resolveAuthority({ callerSessionId }, entry, alias)
    if (!initial.allow) return closed("share_file is not allowed by the current rules; nothing was sent.")
    const origin = await this.deps.getOAuthOrigin(entry)
    if (origin === undefined || origin !== new URL(DRIVE_SHARE_ENDPOINT).origin) {
      return closed("the stored Google Drive login cannot be verified for this import; nothing was sent.")
    }
    const authority: DriveShareAuthority = Object.freeze({
      callerSessionId,
      importId: entry.id,
      importFingerprint: importFingerprintOf(entry),
      policyFingerprint: initial.fingerprint,
      args,
      argsHash: driveShareArgsHash(args),
    })

    let token: string
    try {
      token = await this.deps.getAccessToken(entry)
    } catch {
      return closed("Google Drive access is not available; nothing was sent.")
    }
    const client = (this.deps.createClient ?? createDriveModernClient)({
      url: this.deps.endpoint ?? DRIVE_SHARE_ENDPOINT,
      prepareHeaders: async () => ({ authorization: `Bearer ${token}` }),
    })
    hold(client)

    try {
      await client.connect(signal)
    } catch {
      return closed("the Google Drive service could not be discovered; nothing was sent.")
    }
    await call.recheck?.()

    const first = await client.start(args, {
      signal,
      deadline,
      beforePost: () => {
        if (signal.aborted) throw new Error("aborted_before_post")
        if (this.now() >= deadline) throw new Error("deadline_before_post")
      },
    })
    if (first.kind === "not-sent") {
      return signal.aborted ? interrupted(signal, "nothing was sent.") : closed("share_file was not sent; nothing was sent.")
    }
    if (first.kind === "unknown") return unknown("share_file may or may not have been applied")
    if (first.kind === "complete") {
      return unknown(
        isErrorResult(first.result)
          ? "the service returned an error instead of asking for confirmation"
          : "the service completed share_file without asking for confirmation",
      )
    }
    if (signal.aborted) return interrupted(signal, "no confirmation response was sent.")

    const rawState = (first.result as { requestState?: unknown }).requestState
    if (rawState !== undefined && typeof rawState !== "string") {
      return closed("the service question carries an unusable state; no confirmation response was sent.")
    }
    const decoded = decodeDriveShareForm(first.result, rawState)
    if (!decoded.ok) {
      return closed("the service asked a question the relay cannot safely represent; no confirmation response was sent.")
    }
    const serviceText = [decoded.form.title, decoded.form.message].filter(Boolean).join("\n\n")
    const act = renderDriveShareAct(args)
    if (!serviceText || `${act}\n\nService question:\n${serviceText}`.length > TELEGRAM_TEXT_LIMIT) {
      return closed("the service question could not be shown in full; no confirmation response was sent.")
    }

    const payload = { relay: "drive-share", argsHash: authority.argsHash, authority }
    const requester = { sessionId: callerSessionId }
    const approval = this.deps.approvals.request(
      {
        kind: MCP_INPUT_REQUIRED_KIND,
        title: "Approve Google Drive share",
        preview: { act, serviceText },
        payload,
        approver: "human",
        channels: ["telegram"],
        intake: { operationId: newOperationId(), personal: true },
        expiresAt: new Date(deadline).toISOString(),
        target: `mcp:${entry.id}/${DRIVE_SHARE_TOOL}`,
      },
      requester,
    )
    slot.approvalId = approval.id
    if (approval.personal !== true || approval.channels.length !== 1 || approval.channels[0] !== "telegram") {
      return closed("a personal Telegram card could not be opened; no confirmation response was sent.")
    }

    for (;;) {
      if (signal.aborted) return interrupted(signal, "no confirmation response was sent.")
      const status = this.deps.approvals.get(approval.id)?.status
      if (status === "approved") break
      if (status === "denied") return closed("the owner refused the share; no confirmation response was sent.")
      if (status === "expired") return closed("the share approval expired; no confirmation response was sent.")
      if (status !== "pending") return closed("the share approval was cancelled; no confirmation response was sent.")
      await sleep(100, signal)
    }

    // Every asynchronous preparation comes first; the checks then run right before the commit.
    await call.recheck?.()
    token = await this.deps.getAccessToken(entry)
    const now = await this.revalidate(authority, alias, binding, initial.wouldAsk)
    if (!now.allow) return closed("the authority for this share changed while it was waiting; no confirmation response was sent.")

    const response = buildContinuationResponse(rawState) as DriveContinuationResponse
    const second = await client.resume(args, response, {
      signal,
      deadline,
      // One synchronous section: last checks, then the exact approval is consumed, then the POST leaves.
      beforePost: () => {
        if (signal.aborted) throw new Error("aborted_before_post")
        if (this.now() >= deadline) throw new Error("deadline_before_post")
        if (slot.consumed) throw new Error("already_consumed")
        this.deps.approvals.consume(approval.id, requester, payload)
        slot.consumed = true
      },
    })

    if (second.kind === "not-sent" && !slot.consumed) {
      return signal.aborted
        ? interrupted(signal, "no confirmation response was sent.")
        : closed("the confirmation response was refused locally; no confirmation response was sent.")
    }
    if (second.kind === "input-required") return unknown("the service asked another question after the confirmation, and the attempt is closed")
    if (second.kind !== "complete" || isErrorResult(second.result)) {
      return unknown("the confirmation response may or may not have been applied")
    }
    return { ok: true, result: second.result }
  }

  private async revalidate(
    authority: DriveShareAuthority,
    calledAs: string,
    opened: DriveShareBinding,
    wouldAskAtOpening: boolean,
  ): Promise<DriveShareRecheck> {
    const binding = await this.deps.getBinding()
    if (!binding || binding.importId !== opened.importId || binding.endpoint !== DRIVE_SHARE_ENDPOINT) {
      return { allow: false, code: "binding_changed" }
    }
    const current = await this.deps.getEntry(authority.importId)
    if (!current) return { allow: false, code: "import_missing" }
    if (current.snapshot.url !== DRIVE_SHARE_ENDPOINT) return { allow: false, code: "url_changed" }
    if (importFingerprintOf(current) !== authority.importFingerprint) return { allow: false, code: "import_changed" }
    if ((await this.deps.getOAuthOrigin(current)) !== new URL(DRIVE_SHARE_ENDPOINT).origin) {
      return { allow: false, code: "origin_changed" }
    }
    const rules = await this.deps.resolveAuthority(authority, current, calledAs)
    if (!rules.allow) return { allow: false, code: "policy_denied" }
    if (rules.wouldAsk && !wouldAskAtOpening) return { allow: false, code: "card_now_required" }
    if (rules.fingerprint !== authority.policyFingerprint) return { allow: false, code: "policy_changed" }
    return { allow: true }
  }
}
