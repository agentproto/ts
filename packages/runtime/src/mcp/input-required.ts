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
import { MCP_INPUT_REQUIRED_KIND } from "../approvals/request-intake/caller-fields.js"
import { newOperationId } from "../approvals/request-intake/index.js"
import type { ImportedMcpEntry } from "./imports.js"
import type { ProxyCallOutcome } from "./proxy.js"
import { createDriveModernClient, type DriveContinuationResponse, type DriveModernClient } from "./modern/drive-client.js"
import type { ShareNotice } from "./modern/share-notice.js"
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
} from "./modern/drive-share.js"

export { MCP_INPUT_REQUIRED_KIND }

/** The wait always ends: ten minutes, or sooner when the call itself ends sooner. */
export const DRIVE_SHARE_DEFAULT_DEADLINE_MS = 10 * 60 * 1000
const MAX_REGISTRY = 1000
/** Telegram's limit for one message, in UTF-16 units. */
const TELEGRAM_TEXT_LIMIT = 4096

const UNKNOWN_ADVICE = "check with the person before a further action"
const RECONNECTED_MESSAGE = "the account of this import was connected again while the service question was open; nothing was sent"
/** Why sharing closed, in the words of the owner notice: a proven share, or an outcome nobody knows. */
const closedAfterUnasked = (proven: boolean): string =>
  `${proven ? "an earlier share went through without the usual confirmation" : "the outcome of an earlier share is unknown"}, so share_file is closed until the daemon restarts; check the file's access in Drive. Nothing was sent now.`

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
    authority: Pick<DriveShareAuthority, "callerSessionId" | "args">,
    entry: ImportedMcpEntry,
    calledAs: string,
  ) => Promise<DriveShareAuthorityNow>
  /** `serverOrigin` of the stored OAuth login; undefined when it cannot be verified. */
  getOAuthOrigin: (entry: ImportedMcpEntry) => Promise<string | undefined>
  /** Names the stored login: the same after a token refresh, another after each new login. */
  getLogin: (entry: ImportedMcpEntry) => Promise<string | undefined>
  /** Tells the owner on Telegram; kept and sent later when it cannot leave now. */
  tellOwner: (notice: ShareNotice) => Promise<void>
  /** Written before a first send, removed once its outcome is recorded; throws when it cannot be written. */
  holdSend: (notice: ShareNotice) => () => void
  /** An earlier run stopped with a first send unread: the relay starts closed. */
  unreadSendLeft?: boolean
  /** The relay closes: no further delivery attempt. */
  stopTelling?: () => void
  /** A fresh bearer access token for the import. */
  getAccessToken: (entry: ImportedMcpEntry) => Promise<string>
  /** Endpoint override for tests; defaults to the official Drive endpoint. */
  endpoint?: string
  /** Client factory override for tests. */
  createClient?: typeof createDriveModernClient
  now?: () => number
  /** Override for tests of the default deadline. */
  defaultDeadlineMs?: number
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

type Revalidation =
  | { outcome: "same" }
  /** The rules, grants or pin changed and the call is still admitted: the owner is asked again. */
  | { outcome: "changed"; rules: DriveShareAuthorityNow }
  | { outcome: "refused"; why: string }

const SHOWN_AGAIN = "Shown again: the local rules changed while the previous card was open."

/**
 * Whether a completion proves that the share was applied. The service documents
 * one response field, `shareableLink`, filled when the file is shared; a
 * permission identifier counts too. Anything else proves nothing, and free text
 * beside a proof voids it: it may be saying the opposite.
 */
function provesShare(result: unknown): boolean {
  const r = result as { isError?: unknown; error?: unknown; structuredContent?: unknown; content?: unknown } | null
  if (r?.isError === true || r?.error != null) return false
  const values: unknown[] = [r?.structuredContent]
  for (const block of Array.isArray(r?.content) ? (r.content as Array<{ type?: unknown; text?: unknown }>) : []) {
    if (block?.type !== "text") continue
    try {
      const value: unknown = JSON.parse(String(block.text))
      // A quoted sentence is free text too.
      if (typeof value === "string") return false
      values.push(value)
    } catch {
      return false
    }
  }
  // A proof beside an error is no proof.
  if (values.some(value => (value as { error?: unknown } | null | undefined)?.error != null)) return false
  return values.some(value => {
    const v = value as { shareableLink?: unknown; permissionId?: unknown; permission?: { id?: unknown } } | null | undefined
    const id = v?.permissionId ?? v?.permission?.id
    return (typeof id === "string" && id.length > 0) || isGoogleLink(v?.shareableLink)
  })
}

function isGoogleLink(value: unknown): boolean {
  if (typeof value !== "string" || !URL.canParse(value)) return false
  const url = new URL(value)
  return url.protocol === "https:" && url.hostname.endsWith(".google.com")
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
  /** Set by a first send that ended without a question, or unread: closed until the daemon restarts. */
  private unasked: { proven: boolean } | undefined
  /** Settles when the first send before this one has been read. */
  private firstSend: Promise<void> = Promise.resolve()

  constructor(private readonly deps: DriveShareRelayDeps) {
    this.now = deps.now ?? Date.now
    if (deps.unreadSendLeft) this.unasked = { proven: false }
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
    this.deps.stopTelling?.()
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

  /**
   * First sends leave one at a time, so that a service that stops asking is
   * noticed on one share before another call sends its own. Waiting for the
   * owner's answer to a card holds nothing back.
   */
  private async oneFirstSend<T>(signal: AbortSignal, send: () => Promise<T>): Promise<T> {
    const before = this.firstSend
    let release!: () => void
    this.firstSend = new Promise(resolve => { release = resolve })
    try {
      await new Promise<void>(resolve => {
        if (signal.aborted) return resolve()
        signal.addEventListener("abort", () => resolve(), { once: true })
        void before.then(() => resolve())
      })
      // An aborted waiter goes on to `send`, whose own check refuses the POST.
      return await send()
    } finally {
      void before.then(release)
    }
  }

  private closeAfterUnasked(proven: boolean, args: DriveShareArgs): void {
    if (this.unasked) return
    this.unasked = { proven }
    const { fileId, emailAddress, role } = args
    void this.deps.tellOwner({ fileId, emailAddress, role, proven }).catch(() => {
      console.warn("[drive-share] the owner could not be told that share_file is now closed")
    })
  }

  /** `undefined` when the call is not a share on the bound official import. */
  async maybeHandle(call: DriveShareCall): Promise<ProxyCallOutcome | undefined> {
    const binding = await this.deps.getBinding()
    if (!binding || call.toolName !== DRIVE_SHARE_TOOL || !isOfficialDriveShareTarget(binding, call.entry)) return undefined

    if (this.unasked) return closed(closedAfterUnasked(this.unasked.proven))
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
    const fallback = this.deps.defaultDeadlineMs ?? DRIVE_SHARE_DEFAULT_DEADLINE_MS
    const lifetime = Math.min(fallback, call.callTimeoutMs ?? fallback)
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

    const initial = await this.deps.resolveAuthority({ callerSessionId, args }, entry, alias)
    if (!initial.allow) return closed("share_file is not allowed by the current rules; nothing was sent.")
    const origin = await this.deps.getOAuthOrigin(entry)
    if (origin === undefined || origin !== new URL(DRIVE_SHARE_ENDPOINT).origin) {
      return closed("the stored Google Drive login cannot be verified for this import; nothing was sent.")
    }
    // Read before the token, so that a login made from here on is seen before the replay.
    const login = await this.deps.getLogin(entry)
    if (login === undefined) return closed("the stored Google Drive login cannot be verified for this import; nothing was sent.")
    let authority: DriveShareAuthority = Object.freeze({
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
    const first = await this.oneFirstSend(signal, async () => {
      await call.recheck?.()
      let release: (() => void) | undefined
      const reply = await client.start(args, {
        signal,
        deadline,
        beforePost: () => {
          if (this.unasked) throw new Error("closed_before_post")
          if (signal.aborted) throw new Error("aborted_before_post")
          if (this.now() >= deadline) throw new Error("deadline_before_post")
          // Last, and in the same synchronous step as the POST: a daemon that stops now leaves this behind.
          const { fileId, emailAddress, role } = args
          release = this.deps.holdSend({ fileId, emailAddress, role, proven: false })
        },
      })
      // Recorded before the next call may send.
      if (reply.kind === "complete" && !isErrorResult(reply.result)) this.closeAfterUnasked(provesShare(reply.result), args)
      // Sent, and the answer never read: the requester gave up, the service stayed silent or the
      // connection was cut. The share may be done without a question.
      if (reply.kind === "unknown") this.closeAfterUnasked(false, args)
      release?.()
      return reply
    })
    if (first.kind === "not-sent") {
      if (this.unasked) return closed(closedAfterUnasked(this.unasked.proven))
      return signal.aborted ? interrupted(signal, "nothing was sent.") : closed("share_file was not sent; nothing was sent.")
    }
    if (first.kind === "refused") return closed(`the service refused share_file (HTTP ${first.status}); nothing was shared.`)
    if (first.kind === "unusable-state") {
      return closed("the service question carries a state that is not text; no confirmation response was sent.")
    }
    if (first.kind === "unknown") {
      return signal.aborted
        ? unknown("the call ended before the service answered, so share_file may or may not have been applied")
        : unknown("share_file may or may not have been applied")
    }
    if (first.kind === "complete") {
      if (isErrorResult(first.result)) return unknown("the service returned an error instead of asking for confirmation")
      if (provesShare(first.result)) return { ok: true, result: first.result }
      return unknown("the service completed share_file without asking for confirmation and proved no share, so check the file's access in Drive")
    }
    if (signal.aborted) return interrupted(signal, "no confirmation response was sent.")

    // A non-string state was already refused by the client, on the wire.
    const rawState = (first.result as { requestState?: string }).requestState
    const decoded = decodeDriveShareForm(first.result, rawState)
    if (!decoded.ok) {
      return closed("the service asked a question the relay cannot safely represent; no confirmation response was sent.")
    }
    const serviceText = [decoded.form.title, decoded.form.message].filter(Boolean).join("\n\n")
    const act = renderDriveShareAct(args)
    if (!serviceText || `${act}\n${SHOWN_AGAIN}\n\nService question:\n${serviceText}`.length > TELEGRAM_TEXT_LIMIT) {
      return closed("the service question could not be shown in full; no confirmation response was sent.")
    }

    const requester = { sessionId: callerSessionId }
    let wouldAskAtOpening = initial.wouldAsk
    let shown = act
    let approvalId: string
    let payload: { relay: "drive-share"; argsHash: string; authority: DriveShareAuthority }
    // One card per reading of the rules. A change while it is open discards the decision and asks again.
    for (;;) {
      if (signal.aborted) return interrupted(signal, "no confirmation response was sent.")
      const unaskedNow = this.unasked
      if (unaskedNow) return closed(closedAfterUnasked(unaskedNow.proven))
      payload = { relay: "drive-share", argsHash: authority.argsHash, authority }
      const approval = this.deps.approvals.request(
        {
          kind: MCP_INPUT_REQUIRED_KIND,
          title: "Approve Google Drive share",
          preview: { act: shown, serviceText },
          payload,
          approver: "human",
          channels: ["telegram"],
          intake: { operationId: newOperationId(), personal: true },
          expiresAt: new Date(deadline).toISOString(),
          target: `mcp:${entry.id}/${DRIVE_SHARE_TOOL}`,
        },
        requester,
      )
      approvalId = approval.id
      slot.approvalId = approvalId
      if (approval.personal !== true || approval.channels.length !== 1 || approval.channels[0] !== "telegram") {
        return closed("a personal Telegram card could not be opened; no confirmation response was sent.")
      }

      for (;;) {
        if (signal.aborted) return interrupted(signal, "no confirmation response was sent.")
        const unaskedNow = this.unasked
        if (unaskedNow) return closed(closedAfterUnasked(unaskedNow.proven))
        const status = this.deps.approvals.get(approvalId)?.status
        if (status === "approved") break
        if (status === "denied") return closed("the owner refused the share; no confirmation response was sent.")
        if (status === "expired") return closed("the share approval expired; no confirmation response was sent.")
        if (status !== "pending") return closed("the share approval was cancelled; no confirmation response was sent.")
        await sleep(100, signal)
      }

      // Every asynchronous preparation comes first; the checks then run right before the commit.
      await call.recheck?.()
      token = await this.deps.getAccessToken(entry)
      let now = await this.revalidate(authority, alias, binding, wouldAskAtOpening, login)
      // Read twice: whatever moved during the first reading, after its own turn, is seen by the second.
      if (now.outcome === "same") now = await this.revalidate(authority, alias, binding, wouldAskAtOpening, login)
      if (now.outcome === "same") break
      if (now.outcome === "refused") {
        return closed(now.why === RECONNECTED_MESSAGE ? now.why : `${now.why}; no confirmation response was sent.`)
      }
      authority = Object.freeze({ ...authority, policyFingerprint: now.rules.fingerprint })
      wouldAskAtOpening = now.rules.wouldAsk
      shown = `${act}\n${SHOWN_AGAIN}`
    }

    const response = buildContinuationResponse(rawState) as DriveContinuationResponse
    const second = await client.resume(args, response, {
      signal,
      deadline,
      // One synchronous section: last checks, then the exact approval is consumed, then the POST leaves.
      beforePost: () => {
        if (this.unasked) throw new Error("closed_before_post")
        if (signal.aborted) throw new Error("aborted_before_post")
        if (this.now() >= deadline) throw new Error("deadline_before_post")
        if (slot.consumed) throw new Error("already_consumed")
        this.deps.approvals.consume(approvalId, requester, payload)
        slot.consumed = true
      },
    })

    if (second.kind === "not-sent" && !slot.consumed) {
      return signal.aborted
        ? interrupted(signal, "no confirmation response was sent.")
        : closed("the confirmation response was refused locally; no confirmation response was sent.")
    }
    if (second.kind === "refused") return closed(`the service refused the confirmation (HTTP ${second.status}); nothing was shared.`)
    if (second.kind === "input-required") return unknown("the service asked another question after the confirmation, and the attempt is closed")
    if (second.kind !== "complete" || isErrorResult(second.result)) {
      return unknown("the confirmation response may or may not have been applied")
    }
    if (!provesShare(second.result)) {
      return unknown("the service ended the confirmed share without proving it, so check the file's access in Drive")
    }
    return { ok: true, result: second.result }
  }

  private async revalidate(
    authority: DriveShareAuthority,
    calledAs: string,
    opened: DriveShareBinding,
    wouldAskAtOpening: boolean,
    login: string,
  ): Promise<Revalidation> {
    const refused = (why: string): Revalidation => ({ outcome: "refused", why })
    const changed = refused("the import or its binding changed while the card was open")
    const binding = await this.deps.getBinding()
    if (!binding || binding.importId !== opened.importId || binding.endpoint !== DRIVE_SHARE_ENDPOINT) return changed
    const current = await this.deps.getEntry(authority.importId)
    if (!current || current.snapshot.url !== DRIVE_SHARE_ENDPOINT) return changed
    if (importFingerprintOf(current) !== authority.importFingerprint) return changed
    const origin = await this.deps.getOAuthOrigin(current)
    if (origin !== new URL(DRIVE_SHARE_ENDPOINT).origin) {
      return refused("the stored Google Drive login can no longer be verified")
    }
    const seenLogin = await this.deps.getLogin(current)
    if (seenLogin !== login) return refused(RECONNECTED_MESSAGE)
    // Read last: the rules are what changes fastest.
    const rules = await this.deps.resolveAuthority(authority, current, calledAs)
    if (!rules.allow) return refused("the local rules now refuse this share")
    if (rules.fingerprint !== authority.policyFingerprint || (rules.wouldAsk && !wouldAskAtOpening)) {
      return { outcome: "changed", rules }
    }
    // A card covers all four facts and the rules that decide the act: read them again here, all together, so
    // that the picture describes one moment instead of five reads in a row. A change that lands after this
    // point and before the confirmation leaves is not seen; it is the instant no set of reads removes.
    const [afterBinding, afterEntry, afterOrigin, afterLogin, afterRules] = await Promise.all([
      this.deps.getBinding(),
      this.deps.getEntry(authority.importId),
      this.deps.getOAuthOrigin(current),
      this.deps.getLogin(current),
      this.deps.resolveAuthority(authority, current, calledAs),
    ])
    if (!afterBinding || afterBinding.importId !== binding.importId || afterBinding.endpoint !== binding.endpoint) return changed
    if (!afterEntry || importFingerprintOf(afterEntry) !== importFingerprintOf(current)) return changed
    if (afterOrigin !== origin) return refused("the stored Google Drive login can no longer be verified")
    if (afterLogin !== seenLogin) return refused(RECONNECTED_MESSAGE)
    if (!afterRules.allow) return refused("the local rules now refuse this share")
    if (afterRules.fingerprint !== authority.policyFingerprint || (afterRules.wouldAsk && !wouldAskAtOpening)) {
      return { outcome: "changed", rules: afterRules }
    }
    return { outcome: "same" }
  }
}
