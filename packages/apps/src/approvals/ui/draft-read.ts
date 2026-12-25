/**
 * What the Rules tab reads of a draft and of the request it opened, checked field by field. Pure: no network, no DOM.
 * A body that is not what the page expects is `undefined` (the page then says it could not read it, and shows nothing of it). Every text is cleaned here
 * and goes on screen as text only. A list or a block longer than what the page shows is cut AND says so (`cut`): the whole change is read where it is confirmed.
 */
import { cleanText } from "@agentproto/approval-ui/read"

/** The ceilings of what is shown: a longer list says "and N more", a longer block is cut where the cut can be seen. */
export const SHOW = { listEntries: 100, entry: 600, blockChars: 256 * 1024, notJudged: 10, notJudgedEntry: 600, words: 600 } as const

type Obj = Record<string, unknown>
const obj = (v: unknown): Obj | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Obj) : undefined)
const text = (v: unknown, max: number): string | undefined => (typeof v === "string" ? cleanText(v, max) : undefined)

export type Verdict = "allow" | "notify" | "ask" | "deny"
export type LayerView = { kind: "defaults" } | { kind: "group" | "agent"; name: string }
export interface GestureView {
  kind: "set" | "remove"
  layer: LayerView
  target: string
  verdict?: Verdict
  responders?: string[]
  exception?: string[] | "none"
}
export interface DiffView { loosens: string[]; tightens: string[]; other: string[]; wide: string[]; /** Entries not shown, over all four lists. */ more: number }
export interface DraftPreviewView { agent: string; target: string; before: string; after: string; unchanged: boolean; because: string }

export interface DraftPage {
  id: string
  /** Milliseconds since the epoch. */
  expiresAt: number
  gesture: GestureView
  diff: DiffView
  /** What the configuration holds that the change would overwrite; absent when the copy is the seal. */
  copyDiff?: DiffView
  preview?: DraftPreviewView
  notJudged: string[]
  /** The block as it would be sealed, pretty-printed and cut at {@link SHOW.blockChars}. */
  block: string
  /** True when the block, or a list, was cut: the whole change is read when it is confirmed. */
  cut: boolean
}

export interface RequestPage {
  id: string
  status: string
  expiresAt?: string
  /** False: no channel but the terminal can answer it. */
  phone: boolean
  outcome?: { applied: boolean; reason?: string; message?: string }
  decided?: { decision: string; channel: string; decidedAt: string }
}

export interface PanelState { draft?: DraftPage; request?: RequestPage }

const VERDICTS: readonly string[] = ["allow", "notify", "ask", "deny"]
/** The id the daemon gives a request: it ends up inside a command, so nothing else is accepted. */
export const REQUEST_ID = /^apr_[A-Za-z0-9]{1,64}$/

function layerOf(v: unknown): LayerView | undefined {
  const o = obj(v)
  if (!o) return undefined
  if (o.kind === "defaults") return { kind: "defaults" }
  const name = text(o.name, 120)
  return (o.kind === "group" || o.kind === "agent") && name !== undefined && name !== "" ? { kind: o.kind, name } : undefined
}

function stringList(v: unknown, max: number, each: number): string[] | undefined {
  return Array.isArray(v) && v.length <= max && v.every(x => typeof x === "string") ? v.map(x => cleanText(x as string, each)) : undefined
}

function gestureOf(v: unknown): GestureView | undefined {
  const o = obj(v)
  const layer = layerOf(o?.layer)
  const target = text(o?.target, 300)
  if (!o || !layer || target === undefined || target === "" || (o.kind !== "set" && o.kind !== "remove")) return undefined
  if (o.kind === "remove") return { kind: "remove", layer, target }
  const verdict = typeof o.verdict === "string" && VERDICTS.includes(o.verdict) ? (o.verdict as Verdict) : undefined
  if (verdict === undefined) return undefined
  const responders = o.responders === undefined ? undefined : stringList(o.responders, 8, 200)
  if (o.responders !== undefined && responders === undefined) return undefined
  const exception = o.exception === undefined ? undefined : o.exception === "none" ? "none" : stringList(o.exception, 8, 200)
  if (o.exception !== undefined && exception === undefined) return undefined
  return { kind: "set", layer, target, verdict, ...(responders !== undefined ? { responders } : {}), ...(exception !== undefined ? { exception } : {}) }
}

function diffOf(v: unknown): DiffView | undefined {
  const o = obj(v)
  if (!o) return undefined
  let more = 0
  const list = (raw: unknown): string[] | undefined => {
    if (!Array.isArray(raw) || !raw.every(x => typeof x === "string")) return undefined
    more += Math.max(0, raw.length - SHOW.listEntries)
    return raw.slice(0, SHOW.listEntries).map(x => cleanText(x as string, SHOW.entry))
  }
  const loosens = list(o.loosens), tightens = list(o.tightens), other = list(o.other), wide = list(o.wide)
  return loosens && tightens && other && wide ? { loosens, tightens, other, wide, more } : undefined
}

function previewOf(v: unknown): DraftPreviewView | undefined | "bad" {
  if (v === undefined) return undefined
  const o = obj(v)
  const before = obj(o?.before), after = obj(o?.after)
  const agent = text(o?.agent, 140), target = text(o?.target, 400)
  const b = text(before?.words, SHOW.words), a = text(after?.words, SHOW.words), because = text(o?.because, 1200)
  if (!o || agent === undefined || target === undefined || b === undefined || a === undefined || because === undefined || typeof o.unchanged !== "boolean") return "bad"
  return { agent, target, before: b, after: a, unchanged: o.unchanged, because }
}

export function readDraft(raw: unknown): DraftPage | undefined {
  const o = obj(raw)
  if (!o) return undefined
  const id = text(o.id, 100)
  const gesture = gestureOf(o.gesture)
  const diff = diffOf(o.diff)
  const copyDiff = o.copyDiff === undefined ? undefined : diffOf(o.copyDiff)
  const preview = previewOf(o.preview)
  const judged = stringList(o.notJudged, SHOW.notJudged, SHOW.notJudgedEntry)
  if (id === undefined || id === "" || !gesture || !diff || (o.copyDiff !== undefined && !copyDiff) || preview === "bad" || !judged || typeof o.expiresAt !== "number" || !Number.isFinite(o.expiresAt)) return undefined
  let block: string
  try { block = JSON.stringify(o.block, null, 2) ?? "" } catch { return undefined }
  if (block === "") return undefined
  const blockCut = block.length > SHOW.blockChars
  return {
    id, expiresAt: o.expiresAt, gesture, diff, ...(copyDiff ? { copyDiff } : {}), ...(preview ? { preview } : {}), notJudged: judged,
    block: blockCut ? block.slice(0, SHOW.blockChars) : block,
    cut: blockCut || diff.more > 0 || (copyDiff?.more ?? 0) > 0,
  }
}

export function readRequest(raw: unknown): RequestPage | undefined {
  const o = obj(raw)
  if (!o) return undefined
  const id = typeof o.id === "string" && REQUEST_ID.test(o.id) ? o.id : undefined
  const status = text(o.status, 40)
  if (id === undefined || status === undefined || status === "" || typeof o.phone !== "boolean") return undefined
  let outcome: RequestPage["outcome"]
  if (o.outcome !== undefined) {
    const oc = obj(o.outcome)
    if (!oc || typeof oc.applied !== "boolean") return undefined
    const reason = text(oc.reason, 80), message = text(oc.message, 400)
    outcome = { applied: oc.applied, ...(reason !== undefined && reason !== "" ? { reason } : {}), ...(message !== undefined && message !== "" ? { message } : {}) }
  }
  let decided: RequestPage["decided"]
  if (o.decided !== undefined) {
    const d = obj(o.decided)
    const decision = text(d?.decision, 20), channel = text(d?.channel, 40), at = text(d?.decidedAt, 40)
    if (decision === undefined || channel === undefined || at === undefined) return undefined
    decided = { decision, channel, decidedAt: at }
  }
  const expiresAt = o.expiresAt === undefined ? undefined : text(o.expiresAt, 40)
  return { id, status, phone: o.phone, ...(expiresAt !== undefined ? { expiresAt } : {}), ...(outcome ? { outcome } : {}), ...(decided ? { decided } : {}) }
}

/** `{ ok: true, draft }` (a draft just prepared). */
export function readDraftAnswer(body: unknown): DraftPage | undefined {
  const o = obj(body)
  return o?.ok === true ? readDraft(o.draft) : undefined
}

/** `{ ok: true, request }` (a request just sent or cancelled). */
export function readRequestAnswer(body: unknown): RequestPage | undefined {
  const o = obj(body)
  return o?.ok === true ? readRequest(o.request) : undefined
}

/** `{ ok: true, draft?, request? }`: a part that cannot be read makes the whole answer unread, never half of it. */
export function readState(body: unknown): PanelState | undefined {
  const o = obj(body)
  if (o?.ok !== true) return undefined
  const draft = o.draft === undefined ? undefined : readDraft(o.draft)
  const request = o.request === undefined ? undefined : readRequest(o.request)
  if ((o.draft !== undefined && !draft) || (o.request !== undefined && !request)) return undefined
  return { ...(draft ? { draft } : {}), ...(request ? { request } : {}) }
}
