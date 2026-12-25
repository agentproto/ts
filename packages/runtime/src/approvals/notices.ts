/**
 * The notices of the `notify` verdict (AIP-7 §The `notify` verdict): what a
 * call that went through without a question leaves for the person.
 *
 * One file, `notices.json`, in the approvals directory. Every operation reads
 * it, changes it and writes it back synchronously (temporary file, fsync,
 * rename), so two calls of one daemon can never lose each other's count. A file
 * that cannot be read is never overwritten: recording throws, and the gate then
 * asks instead of letting the call through.
 *
 * Nothing here is reachable by a model: no tool and no route writes, marks or
 * acknowledges a notice.
 */

import { randomUUID } from "node:crypto"
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { canonicalPayloadFor, sha256Hex } from "./canonical.js"
import { maskSecrets } from "./mask-secrets.js"
import { maskedPreview, PREVIEW_MAX_DEPTH, PREVIEW_MAX_ITEMS } from "./masked-preview.js"

export const NOTICES_FILE = "notices.json"
export const NOTICES_MAX = 500
export const NOTICE_OPERATION_IDS_MAX = 50
export const NOTICE_PREVIEW_MAX = 2_000
const RULE_IDS_MAX = 16
const NAME_MAX = 440

/** What the gate hands over for one call about to go through. */
export interface NoticeInput {
  agent?: string
  target: string
  policyRuleIds: string[]
  /** The content of the call, before any masking: only its digest is kept. */
  payload: unknown
  /** What the person is shown of it: masked and cut before it is kept. */
  shown: unknown
  /** The payload does not tell this call apart from another: never grouped. */
  incomparable?: true
  /** The facts the rule conditions read, and the digest of their values before masking. */
  facts?: Record<string, unknown>
  factsDigest?: string
  /** Minted by the daemon for this call. */
  operationId: string
}

export interface Notice {
  id: string
  agent?: string
  target: string
  policyRuleIds: string[]
  /** What of `agent`, `target` and `policyRuleIds` is shown cut. Grouping compares them whole. */
  shortened?: ("agent" | "target" | "policyRuleIds")[]
  /** How many rule ids are not in `policyRuleIds`. */
  ruleIdsLeftOut?: number
  inputHash: string
  preview: unknown
  facts?: unknown
  /** The latest calls this notice stands for, at most {@link NOTICE_OPERATION_IDS_MAX}. */
  operationIds: string[]
  /** How many of the `count` calls are not in `operationIds`. */
  missing: number
  firstAt: string
  lastAt: string
  count: number
  readAt?: string
}

/** A notice as it is kept: with the key that tells which calls it groups. Never shown. */
type Stored = Notice & { groupKey?: string }

interface NoticesFile {
  version: 1
  /** Unread notices dropped by the bound and not yet acknowledged. */
  dropped: number
  notices: Stored[]
}

/** The file is there and is not what this store writes. It says nothing of what the file holds. */
export class NoticesUnreadable extends Error {
  readonly code = "notices_unreadable"
  constructor() {
    super("the notices file cannot be read")
  }
}

export interface NoticeStore {
  /** Records one call. Throws when it cannot be kept. */
  record(input: NoticeInput): Notice
  list(): Notice[]
  /** Unread notices dropped and not yet acknowledged. */
  dropped(): number
  /** Marks read what the person saw: `count` calls. A call beyond it stays unread, in a new notice. */
  markRead(id: string, count: number): void
  /** Acknowledges the dropped notices the person saw: `count` of them. A later loss adds to what is left. */
  acknowledgeDropped(count: number): void
}

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 3)}...` : text)

/** Credential-shaped spans hidden in every string and key, as deep as the preview goes. */
function hideShapes(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return maskSecrets(value)
  if (value === null || typeof value !== "object" || depth > PREVIEW_MAX_DEPTH) return value
  if (Array.isArray(value)) return value.slice(0, PREVIEW_MAX_ITEMS).map(v => hideShapes(v, depth + 1))
  return Object.fromEntries(Object.entries(value).slice(0, PREVIEW_MAX_ITEMS).map(([k, v]) => [maskSecrets(k), hideShapes(v, depth + 1)]))
}

/** `agent`, `target` and the rule ids as they are shown: masked, bounded, and saying what was cut. */
function namesOf(input: NoticeInput): Pick<Notice, "agent" | "target" | "policyRuleIds" | "shortened" | "ruleIdsLeftOut"> {
  const shortened = new Set<NonNullable<Notice["shortened"]>[number]>()
  const name = (field: "agent" | "target" | "policyRuleIds", value: string): string => {
    const masked = maskSecrets(value)
    if (masked.length > NAME_MAX) shortened.add(field)
    return cut(masked, NAME_MAX)
  }
  const agent = input.agent === undefined ? undefined : name("agent", input.agent)
  const target = name("target", input.target)
  const policyRuleIds = input.policyRuleIds.slice(0, RULE_IDS_MAX).map(id => name("policyRuleIds", id))
  const leftOut = input.policyRuleIds.length - policyRuleIds.length
  if (leftOut > 0) shortened.add("policyRuleIds")
  return {
    ...(agent !== undefined ? { agent } : {}),
    target,
    policyRuleIds,
    ...(shortened.size > 0 ? { shortened: [...shortened] } : {}),
    ...(leftOut > 0 ? { ruleIdsLeftOut: leftOut } : {}),
  }
}

/** The masked and bounded copy a person reads. Shapes are hidden before anything is cut, so a cut never leaves half a credential. */
function previewOf(value: unknown): unknown {
  const masked = maskedPreview(hideShapes(value))
  const text = JSON.stringify(masked)
  return text.length > NOTICE_PREVIEW_MAX ? cut(text, NOTICE_PREVIEW_MAX) : masked
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0

function isStored(v: unknown): v is Stored {
  if (typeof v !== "object" || v === null) return false
  const n = v as Partial<Stored>
  return typeof n.id === "string" && typeof n.target === "string" && Array.isArray(n.policyRuleIds) && Array.isArray(n.operationIds)
    && isCount(n.count) && isCount(n.missing) && typeof n.firstAt === "string" && typeof n.lastAt === "string"
}

const publicOf = ({ groupKey: _key, ...notice }: Stored): Notice => notice

/** Keeps the bound: the read notices leave first, then the oldest unread ones, which are counted. */
function bound(file: NoticesFile): void {
  let over = file.notices.length - NOTICES_MAX
  if (over <= 0) return
  const oldestFirst = [...file.notices].sort((a, b) => Number(a.readAt === undefined) - Number(b.readAt === undefined) || a.lastAt.localeCompare(b.lastAt))
  const gone = new Set<Stored>()
  for (const notice of oldestFirst) {
    if (over <= 0) break
    gone.add(notice)
    if (notice.readAt === undefined) file.dropped += 1
    over -= 1
  }
  file.notices = file.notices.filter(n => !gone.has(n))
}

export function createNoticeStore(dir: string, now: () => Date = () => new Date()): NoticeStore {
  const path = join(dir, NOTICES_FILE)

  const read = (): NoticesFile => {
    let text: string
    try {
      text = readFileSync(path, "utf8")
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, dropped: 0, notices: [] }
      throw err
    }
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      // The parser's own message quotes the file.
      throw new NoticesUnreadable()
    }
    const file = raw as Partial<NoticesFile> | null
    if (file?.version !== 1 || !isCount(file.dropped) || !Array.isArray(file.notices) || !file.notices.every(isStored)) throw new NoticesUnreadable()
    return file as NoticesFile
  }

  const write = (file: NoticesFile): void => {
    bound(file)
    mkdirSync(dir, { recursive: true })
    const tmp = `${path}.tmp.${process.pid}`
    try {
      const fd = openSync(tmp, "w", 0o600)
      try {
        writeFileSync(fd, JSON.stringify(file), "utf8")
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, path)
    } catch (err) {
      rmSync(tmp, { force: true })
      throw err
    }
  }

  return {
    record(input) {
      const file = read()
      const at = now().toISOString()
      const inputHash = sha256Hex(canonicalPayloadFor(input.payload))
      // Grouped only when everything that tells two calls apart can be compared, on the values before masking.
      const comparable = input.incomparable !== true && (input.facts === undefined || input.factsDigest !== undefined)
      const groupKey = comparable
        ? sha256Hex(canonicalPayloadFor([input.agent ?? null, input.target, input.policyRuleIds, inputHash, input.factsDigest ?? null]))
        : undefined
      const same = groupKey === undefined ? undefined : file.notices.find(n => n.readAt === undefined && n.groupKey === groupKey)
      if (same !== undefined) {
        // The same operation checked twice is one call.
        if (same.operationIds.includes(input.operationId)) return publicOf(same)
        same.count += 1
        same.lastAt = at
        same.operationIds = [...same.operationIds, input.operationId].slice(-NOTICE_OPERATION_IDS_MAX)
        same.missing = same.count - same.operationIds.length
        write(file)
        return publicOf(same)
      }
      const notice: Stored = {
        id: `ntc_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        ...namesOf(input),
        inputHash,
        preview: previewOf(input.shown),
        ...(input.facts !== undefined ? { facts: previewOf(input.facts) } : {}),
        operationIds: [input.operationId],
        missing: 0,
        firstAt: at,
        lastAt: at,
        count: 1,
        ...(groupKey !== undefined ? { groupKey } : {}),
      }
      file.notices.push(notice)
      write(file)
      return publicOf(notice)
    },

    list: () => read().notices.map(publicOf),
    dropped: () => read().dropped,

    markRead(id, count) {
      if (!Number.isInteger(count) || count <= 0) return
      const file = read()
      const notice = file.notices.find(n => n.id === id && n.readAt === undefined)
      if (notice === undefined) return
      const rest = notice.count - count
      if (rest > 0) {
        // `operationIds` holds the latest calls: the first of them is call number `missing` of the notice.
        const seen = Math.max(0, count - notice.missing)
        const later = notice.operationIds.slice(seen)
        file.notices.push({ ...notice, id: `ntc_${randomUUID().replace(/-/g, "").slice(0, 16)}`, operationIds: later, missing: rest - later.length, firstAt: notice.lastAt, count: rest })
        notice.operationIds = notice.operationIds.slice(0, seen)
        notice.count = count
        notice.missing = count - notice.operationIds.length
      }
      notice.readAt = now().toISOString()
      write(file)
    },

    acknowledgeDropped(count) {
      if (!Number.isInteger(count) || count <= 0) return
      const file = read()
      file.dropped = Math.max(0, file.dropped - count)
      write(file)
    },
  }
}
