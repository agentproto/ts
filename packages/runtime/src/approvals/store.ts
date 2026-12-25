/**
 * Filesystem persistence for approval requests — `<homeDir>/<id>/request.json`
 * (the `ApprovalRecord`, everything except the payload bytes),
 * `<homeDir>/<id>/payload.json` (canonical JSON of the gated payload, what
 * `signArtifact` hashes and signs), and `<homeDir>/<id>/card-ticket.json`
 * (the `ui_card` channel's one-time ticket — hash only). Atomic
 * write-tmp+rename, same recipe as `agentproto-dir.ts` / `task-ledger.ts`.
 * Everything reloads at boot: a pending request (and a live card ticket)
 * survives a daemon restart.
 *
 * Except a short-lived request (an id that starts with `apd_`, a device grant):
 * it is written under `<homeDir>/.ephemeral/<id>/`, which no loader reads. It is
 * never reloaded, so a restart closes it, and an older daemon that skips dot
 * entries the same way never sees it at all (it can never become a request of
 * the operator there). Such folders are pruned a day after they were written.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { join } from "node:path"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"

import type {
  AdapterStateEntry,
  ApprovalRecord,
  CardTicketRecord,
  RelayOutboxEntry,
  ReachReceiptEntry,
  RelayedMarker,
} from "./types.js"

export function defaultApprovalsHomeDir(): string {
  return join(agentprotoHome(), "approvals")
}

function writeJsonAtomic(path: string, data: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true })
  const tmp = `${path}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, path)
}

function readJsonIfExists<T>(path: string): T | undefined {
  if (!existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T
  } catch {
    return undefined
  }
}

/** The folder of the requests that never outlive the daemon process (see the module doc). */
export const EPHEMERAL_APPROVALS_DIR = ".ephemeral"
/** The id prefix of such a request. */
export const EPHEMERAL_APPROVAL_PREFIX = "apd_"
const EPHEMERAL_KEEP_MS = 24 * 60 * 60 * 1000
export const isEphemeralApproval = (id: string): boolean => id.startsWith(EPHEMERAL_APPROVAL_PREFIX)

function approvalDir(homeDir: string, id: string): string {
  return isEphemeralApproval(id) ? join(homeDir, EPHEMERAL_APPROVALS_DIR, id) : join(homeDir, id)
}
/** Where a request's files live (its id decides). */
export const approvalDirOf = approvalDir
/** Remove what a request that failed to open left behind. */
export function removeApprovalDir(homeDir: string, id: string): void {
  rmSync(approvalDir(homeDir, id), { recursive: true, force: true })
}

/** At start: the short-lived requests of an earlier process are not read (they are closed); their folders go after a day. */
function pruneEphemeral(homeDir: string, now = Date.now()): void {
  const dir = join(homeDir, EPHEMERAL_APPROVALS_DIR)
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const id of entries) {
    try {
      if (now - statSync(join(dir, id)).mtimeMs > EPHEMERAL_KEEP_MS) rmSync(join(dir, id), { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

function requestPath(homeDir: string, id: string): string {
  return join(approvalDir(homeDir, id), "request.json")
}

function payloadPath(homeDir: string, id: string): string {
  return join(approvalDir(homeDir, id), "payload.json")
}

function cardTicketPath(homeDir: string, id: string): string {
  return join(approvalDir(homeDir, id), "card-ticket.json")
}

function relayOutboxPath(homeDir: string, id: string): string {
  return join(approvalDir(homeDir, id), "relay-outbox.json")
}

function adapterStatePath(homeDir: string, id: string): string {
  return join(approvalDir(homeDir, id), "adapter-state.json")
}

/** The pre-extraction layout: one file per adapter, written before adapter
 *  state became generic. Still read, so a card sent before an upgrade still
 *  decides after it; new writes always go to the generic file. */
function legacyAdapterStatePath(homeDir: string, id: string, adapter: string): string {
  return join(approvalDir(homeDir, id), `${adapter}-card.json`)
}

function reachPath(homeDir: string, id: string): string {
  return join(approvalDir(homeDir, id), "reach.json")
}

function relayedPath(homeDir: string, id: string): string {
  return join(approvalDir(homeDir, id), "relayed.json")
}

/** Workspace-relative path to `<id>/payload.json` — what `signArtifact`
 *  takes as its `artifactPath` (relative to the governance workspace root,
 *  which IS this same `homeDir`). */
export function payloadRelativePath(id: string): string {
  return isEphemeralApproval(id) ? `${EPHEMERAL_APPROVALS_DIR}/${id}/payload.json` : `${id}/payload.json`
}

export function writePayload(homeDir: string, id: string, canonicalJson: string): void {
  mkdirSync(approvalDir(homeDir, id), { recursive: true })
  const tmp = `${payloadPath(homeDir, id)}.tmp.${process.pid}`
  writeFileSync(tmp, canonicalJson, { encoding: "utf8", mode: 0o600 })
  renameSync(tmp, payloadPath(homeDir, id))
}

export function writeApprovalRecord(homeDir: string, record: ApprovalRecord): void {
  writeJsonAtomic(requestPath(homeDir, record.id), record)
}

export function readApprovalRecord(homeDir: string, id: string): ApprovalRecord | undefined {
  return readJsonIfExists<ApprovalRecord>(requestPath(homeDir, id))
}

/** The pinned payload's parsed JSON, read back from `<id>/payload.json`.
 *  `undefined` when the file is missing or not valid JSON. */
export function readPayload(homeDir: string, id: string): unknown | undefined {
  return readJsonIfExists<unknown>(payloadPath(homeDir, id))
}

export function writeCardTicket(homeDir: string, ticket: CardTicketRecord): void {
  writeJsonAtomic(cardTicketPath(homeDir, ticket.approvalId), ticket)
}

export function readCardTicket(homeDir: string, id: string): CardTicketRecord | undefined {
  return readJsonIfExists<CardTicketRecord>(cardTicketPath(homeDir, id))
}

/** Load every persisted approval, keyed by id — the boot-recovery pass. A
 *  directory whose `request.json` is missing or malformed is skipped
 *  (mirrors the task ledger's "malformed = ignored" loader policy). */
export function loadAllApprovals(homeDir: string): Map<string, ApprovalRecord> {
  const out = new Map<string, ApprovalRecord>()
  if (!existsSync(homeDir)) return out
  pruneEphemeral(homeDir)
  let entries: string[]
  try {
    entries = readdirSync(homeDir)
  } catch {
    return out
  }
  for (const id of entries) {
    if (id.startsWith(".") || id === "audit" || id === "_secrets.json") continue
    const record = readApprovalRecord(homeDir, id)
    if (record && record.id === id) out.set(id, record)
  }
  return out
}

/** Load every persisted card ticket, keyed by approval id — same
 *  best-effort boot-recovery pass as `loadAllApprovals`. */
export function loadAllCardTickets(homeDir: string): Map<string, CardTicketRecord> {
  const out = new Map<string, CardTicketRecord>()
  if (!existsSync(homeDir)) return out
  let entries: string[]
  try {
    entries = readdirSync(homeDir)
  } catch {
    return out
  }
  for (const id of entries) {
    if (id.startsWith(".") || id === "audit" || id === "_secrets.json") continue
    const ticket = readCardTicket(homeDir, id)
    if (ticket && ticket.approvalId === id) out.set(id, ticket)
  }
  return out
}

export function writeRelayOutbox(homeDir: string, entry: RelayOutboxEntry): void {
  writeJsonAtomic(relayOutboxPath(homeDir, entry.approvalId), entry)
}

export function removeRelayOutbox(homeDir: string, id: string): void {
  rmSync(relayOutboxPath(homeDir, id), { force: true })
}

/** Every undelivered relay entry, keyed by approval id, the boot-recovery
 *  pass. Malformed files are ignored, same policy as the other loaders. */
export function loadAllRelayOutbox(homeDir: string): RelayOutboxEntry[] {
  const out: RelayOutboxEntry[] = []
  if (!existsSync(homeDir)) return out
  let entries: string[]
  try {
    entries = readdirSync(homeDir)
  } catch {
    return out
  }
  for (const id of entries) {
    if (id.startsWith(".") || id === "audit" || id === "_secrets.json") continue
    const entry = readJsonIfExists<RelayOutboxEntry>(relayOutboxPath(homeDir, id))
    if (
      entry &&
      entry.approvalId === id &&
      (entry.decision === "approved" || entry.decision === "denied") &&
      typeof entry.attempts === "number"
    ) {
      out.push(entry)
    }
  }
  return out
}

/** The generic adapter-state map of one approval, or undefined when the file
 *  is missing or malformed. */
function readAdapterStateMap(homeDir: string, id: string): Record<string, unknown> | undefined {
  const file = readJsonIfExists<Record<string, unknown>>(adapterStatePath(homeDir, id))
  if (!file || typeof file !== "object" || Array.isArray(file)) return undefined
  return file
}

/** Write one adapter's state, merging into the generic map. */
export function writeAdapterState(homeDir: string, id: string, adapter: string, state: unknown): void {
  const map = readAdapterStateMap(homeDir, id) ?? {}
  map[adapter] = state
  writeJsonAtomic(adapterStatePath(homeDir, id), map)
}

/** Drop one adapter's state: the generic map's key, and the legacy
 *  single-adapter file when one is still there. A map left with no key
 *  removes its file, so a closed card leaves no empty state behind. */
export function removeAdapterState(homeDir: string, id: string, adapter: string): void {
  const map = readAdapterStateMap(homeDir, id)
  if (map && adapter in map) {
    const rest: Record<string, unknown> = { ...map }
    delete rest[adapter]
    if (Object.keys(rest).length === 0) rmSync(adapterStatePath(homeDir, id), { force: true })
    else writeJsonAtomic(adapterStatePath(homeDir, id), rest)
  }
  rmSync(legacyAdapterStatePath(homeDir, id, adapter), { force: true })
}

/** One adapter's state for one approval: the generic file first, then the
 *  legacy single-adapter file. `undefined` when neither exists or the file
 *  is malformed — the adapter validates the shape of what it reads. */
export function readAdapterState(homeDir: string, id: string, adapter: string): unknown | undefined {
  const map = readAdapterStateMap(homeDir, id)
  if (map && adapter in map) return map[adapter]
  return readJsonIfExists<unknown>(legacyAdapterStatePath(homeDir, id, adapter))
}

/** Every persisted state of one adapter, the boot-recovery pass. Both layouts
 *  are read; malformed files are ignored, same policy as the other loaders. */
export function loadAdapterStates(homeDir: string, adapter: string): AdapterStateEntry[] {
  const out: AdapterStateEntry[] = []
  if (!existsSync(homeDir)) return out
  let entries: string[]
  try {
    entries = readdirSync(homeDir)
  } catch {
    return out
  }
  for (const id of entries) {
    if (id.startsWith(".") || id === "audit" || id === "_secrets.json") continue
    const state = readAdapterState(homeDir, id, adapter)
    if (state !== undefined) out.push({ approvalId: id, adapter, state })
  }
  return out
}

export function writeRelayedMarker(homeDir: string, marker: RelayedMarker): void {
  writeJsonAtomic(relayedPath(homeDir, marker.approvalId), marker)
}

export function hasRelayedMarker(homeDir: string, id: string): boolean {
  return existsSync(relayedPath(homeDir, id))
}

/** Every REACH attempt for one approval, oldest first (`<id>/reach.json`).
 *  A missing or malformed file reads as no attempt. */
export function readReachReceipts(homeDir: string, id: string): ReachReceiptEntry[] {
  const file = readJsonIfExists<{ receipts?: unknown }>(reachPath(homeDir, id))
  if (!file || !Array.isArray(file.receipts)) return []
  return file.receipts.filter(
    (r): r is ReachReceiptEntry =>
      r !== null &&
      typeof r === "object" &&
      typeof (r as ReachReceiptEntry).dedupeKey === "string" &&
      typeof (r as ReachReceiptEntry).adapterId === "string" &&
      typeof (r as ReachReceiptEntry).status === "string",
  )
}

/** Append one attempt. The file only ever grows: earlier entries are kept
 *  as they were read. */
export function appendReachReceipt(homeDir: string, id: string, entry: ReachReceiptEntry): void {
  writeJsonAtomic(reachPath(homeDir, id), { receipts: [...readReachReceipts(homeDir, id), entry] })
}
