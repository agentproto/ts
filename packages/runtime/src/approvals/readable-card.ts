/**
 * The readable card of an approval request: the daemon fills it from what it
 * knows (the type, the origin, the reason, the control) and from the tool's
 * own declaration and the real arguments. The result is a preview in the
 * `{ summary, sections }` convention, so every channel card, the MCP Apps card
 * and the "Voir" page all render the same text. No value is shown as raw JSON.
 *
 * A tool declares how to read its arguments in its TOOL.md metadata, under
 * {@link TOOL_CARD_METADATA_KEY}:
 *
 *   title:   the card title ("Create an access key")
 *   subject: the argument that names what the call acts on (shown as "On")
 *   effect:  one sentence on what happens when it is approved
 *   fields:  per argument, in the order to show them:
 *     label:    the line label ("Limit")
 *     template: the line text; `{value}`, `{count}` and `{items}` (a list,
 *               "a, b and c") are filled from the argument
 *     one:      the template when a list holds exactly one item
 *     absent:   the text when the argument is missing, null or empty
 *               ("all models"); without it, a missing argument is not shown
 *     hidden:   leave the argument out
 *
 * A tool without a declaration shows its arguments as a list of
 * `Label: value` lines.
 *
 * What the card guarantees about the person reading it:
 *   - the daemon's own lines (Type, Tool, Why, Requested by, Control, State) are
 *     never cut and never imitated: an argument whose name reads like one of
 *     them, or like a declared label, is shown as `Argument "<name>"`;
 *   - a value from the caller never looks like a new line of the card: the lines
 *     after its first are quoted with `> `;
 *   - values are masked here, once, from the real arguments, and counts come
 *     from the real length; what is left out says so ("N more", "Not shown").
 */

import { parseTargetId } from "../permissions/target-id.js"
import type { ApprovalCategory, ApprovalControl, ApprovalReason, ApprovalSource } from "./classification.js"
import { isSensitiveKey, PREVIEW_MAX_STRING } from "./masked-preview.js"
import type { ApprovalRequester } from "./types.js"

/** The metadata key of a tool's card declaration. */
export const TOOL_CARD_METADATA_KEY = "agentproto.approvalCard"

export interface ToolCardField {
  label?: string
  template?: string
  one?: string
  absent?: string
  hidden?: boolean
}

export interface ToolCardDecl {
  title?: string
  subject?: string
  effect?: string
  fields?: Readonly<Record<string, ToolCardField>>
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined)

/** The card declaration of a tool, read tolerantly: a bad part is ignored. */
export function readToolCardDecl(metadata: Record<string, unknown> | undefined): ToolCardDecl | undefined {
  const raw = metadata?.[TOOL_CARD_METADATA_KEY]
  if (!isRecord(raw)) return undefined
  const fields: Record<string, ToolCardField> = {}
  if (isRecord(raw.fields)) {
    for (const [name, f] of Object.entries(raw.fields)) {
      if (!isRecord(f)) continue
      fields[name] = {
        ...(text(f.label) ? { label: text(f.label)! } : {}),
        ...(text(f.template) ? { template: text(f.template)! } : {}),
        ...(text(f.one) ? { one: text(f.one)! } : {}),
        ...(typeof f.absent === "string" ? { absent: f.absent } : {}),
        ...(f.hidden === true ? { hidden: true } : {}),
      }
    }
  }
  return {
    ...(text(raw.title) ? { title: text(raw.title)! } : {}),
    ...(text(raw.subject) ? { subject: text(raw.subject)! } : {}),
    ...(text(raw.effect) ? { effect: text(raw.effect)! } : {}),
    ...(Object.keys(fields).length > 0 ? { fields } : {}),
  }
}

export const CATEGORY_LABELS: Readonly<Record<ApprovalCategory, string>> = {
  tool: "Tool call",
  outbound: "Outbound message",
  money: "Money",
  secret: "Keys and access",
  browser: "Browser",
  code: "Code",
  install: "Installation",
  authority: "Permissions",
  data: "Data",
  workflow: "Workflow",
  review: "Review",
  other: "Other",
}

const SPACE_LABELS: Readonly<Record<string, string>> = {
  native: "Tool",
  imported: "Tool",
  app: "Tool",
  harness: "Tool",
  action: "Action",
  workflow: "Workflow",
  policy: "Policy",
}

const CONTROL_LABELS: Readonly<Record<ApprovalControl, string>> = {
  host: "The daemon runs the call after the answer and can stop it",
  harness: "The harness can stop it",
  service: "The service checks the answer before it acts",
  workflow: "The workflow waits for the answer",
  none: "Nothing checks the answer afterwards",
  unknown: "Not stated",
}

const REASON_LABELS: Readonly<Record<ApprovalReason, string>> = {
  "agent-rule": "A rule for this agent",
  "shared-rule": "A rule shared by every agent",
  "declared-default": "Default declared by the tool",
  "no-rule": "No rule covers this call",
  exception: "An exception to a rule",
  "agent-request": "The agent asked on its own",
  "service-request": "A service asked",
  unknown: "Not stated",
}

const LIST_SHOWN = 8
const MAX_ARGS = 50
const MAX_NAME_CHARS = 40
/** Caps shared with the cards the channels draw (20 sections; 280 characters per section on the compact card). */
export const CARD_MAX_SECTIONS = 20
export const CARD_MAX_CHARS = 2800
const MAX_SECTION_CHARS = 600
const NEWLINES = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/

/** The titles the daemon keeps for itself, compared lower-case with single spaces. */
const RESERVED = new Set(["type", "tool", "why", "on", "effect", "requested by", "control", "state", "not shown", "cut"])
/** The daemon's own lines: never cut to fit. */
const PROTECTED = new Set(["Type", "Tool", "Why", "Requested by", "Control", "State", "Not shown"])

const normTitle = (t: string): string => t.replace(/\s+/g, " ").trim().toLowerCase()
const oneLine = (t: string, max = MAX_NAME_CHARS): string => {
  const flat = t.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}

/** A value from the caller as card text: the lines after the first are quoted, so none can pass for a line of the card. */
function quoted(text: string): string {
  const lines = text.split(NEWLINES)
  return lines.length === 1 ? text : [lines[0]!, ...lines.slice(1).map(l => (l === "" ? ">" : `> ${l}`))].join("\n")
}

/** "a", "a and b", "a, b and c". */
function enumerate(items: readonly string[]): string {
  if (items.length <= 1) return items.join("")
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`
}

/** "allowedAliases" / "rate_per_minute" → "Allowed aliases" / "Rate per minute". */
export function humanizeKey(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-.]+/g, " ").trim().toLowerCase()
  return words === "" ? key : words[0]!.toUpperCase() + words.slice(1)
}

/** A list as text: the first items, then how many more there really are. */
function listText(items: readonly string[], total: number): string {
  return total > items.length ? `${items.join(", ")} and ${total - items.length} more` : enumerate(items)
}

/**
 * One value as a sentence fragment, never as JSON, masked as it is read: a value
 * under a sensitive key is "hidden", a long string is cut, and a list or an
 * object says how many entries it really has.
 */
function show(v: unknown, depth = 0): string {
  if (v === null || v === undefined) return "none"
  if (typeof v === "boolean") return v ? "yes" : "no"
  if (typeof v === "string") {
    const flat = v.length > PREVIEW_MAX_STRING ? `${v.slice(0, PREVIEW_MAX_STRING)}... (${v.length} chars)` : v
    return quoted(flat)
  }
  if (typeof v !== "object") return String(v)
  if (depth >= 1) return "(details)"
  if (Array.isArray(v)) return listText(v.slice(0, LIST_SHOWN).map(x => show(x, depth + 1)), v.length)
  const entries = Object.entries(v as Record<string, unknown>)
  const parts = entries.slice(0, LIST_SHOWN).map(([k, x]) => `${oneLine(humanizeKey(k)).toLowerCase()}: ${isSensitiveKey(k) ? "hidden" : show(x, depth + 1)}`)
  return entries.length > LIST_SHOWN ? `${parts.join(", ")} and ${entries.length - LIST_SHOWN} more` : parts.join(", ")
}

const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0) || (isRecord(v) && Object.keys(v).length === 0)

function fill(template: string, v: unknown): string {
  const list = Array.isArray(v) ? { text: listText(v.slice(0, LIST_SHOWN).map(x => show(x, 1)), v.length), count: v.length } : undefined
  return quoted(
    template
      .replaceAll("{count}", String(list ? list.count : 1))
      .replaceAll("{items}", list ? list.text : show(v))
      .replaceAll("{value}", show(v)),
  )
}

export interface ReadableCardInput {
  /** The record title, used when the tool declares none. */
  title: string
  target?: string
  category: ApprovalCategory
  categoryVerified: boolean
  reason?: ApprovalReason
  control?: ApprovalControl
  source?: ApprovalSource
  requester: ApprovalRequester
  /** The launch operator of the requesting session, when the daemon proved it. */
  requesterOperator?: string
  tool?: { name: string; description?: string; metadata?: Record<string, unknown> }
  /** The real arguments of the call: masked here, once. */
  args?: unknown
  /** The derived state, when the caller wants it on the card. */
  state?: string
}

export interface ReadableCard {
  title: string
  summary: string
  sections: { title: string; text: string }[]
}

export function buildReadableCard(input: ReadableCardInput): ReadableCard {
  const decl = readToolCardDecl(input.tool?.metadata)
  const title = decl?.title ?? input.title
  const sections: { title: string; text: string }[] = []
  const add = (t: string, body: string | undefined): void => {
    if (body !== undefined && body !== "") sections.push({ title: t, text: body })
  }

  // A title the daemon keeps, or one a declared field already uses, is never lent to an argument.
  const used = new Set<string>(RESERVED)
  for (const f of Object.values(decl?.fields ?? {})) if (f.label) used.add(normTitle(f.label))
  const titled = (label: string, name: string, own: boolean): string => {
    const clean = oneLine(label, 80)
    const n = normTitle(clean)
    if (n === "" || (own ? RESERVED.has(n) : used.has(n))) return `Argument "${oneLine(name)}"`
    used.add(n)
    return clean
  }

  const space = input.target === undefined ? undefined : parseTargetId(input.target)?.space
  const what = space !== undefined && Object.hasOwn(SPACE_LABELS, space) ? SPACE_LABELS[space] : undefined
  const category = CATEGORY_LABELS[input.category] + (input.categoryVerified ? "" : " (not verified)")
  add("Type", what ? `${category} · ${what}` : category)
  // The tool and its owner come from the daemon's data, never from the declaration.
  const parsedTarget = input.target === undefined ? undefined : parseTargetId(input.target)
  const toolName = oneLine(parsedTarget?.name ?? input.tool?.name ?? "", 80)
  const from = input.source === undefined ? undefined : oneLine(input.source.id, 80)
  if (toolName !== "") add("Tool", `${toolName}${from ? `, from ${from}${input.source!.verified ? "" : " (not verified)"}` : ""}`)
  if (input.reason === "declared-default") add("Why", `${from ?? "The tool"} asks for approval by default`)
  else add("Why", REASON_LABELS[input.reason ?? "unknown"])

  const args = isRecord(input.args) ? input.args : undefined
  const names = args ? Object.keys(args) : []
  const considered = names.slice(0, MAX_ARGS)
  const notShown: string[] = []
  const shown = new Set<string>()
  if (decl?.subject && args && !isEmpty(args[decl.subject])) {
    add("On", isSensitiveKey(decl.subject) ? "hidden" : show(args[decl.subject]))
    shown.add(decl.subject)
  }
  const line = (name: string, f: ToolCardField | undefined, v: unknown): void => {
    shown.add(name)
    if (f?.hidden) {
      if (!isEmpty(v)) notShown.push(oneLine(name))
      return
    }
    const label = titled(f?.label ?? humanizeKey(name), name, f !== undefined)
    if (isEmpty(v)) {
      if (f?.absent !== undefined) add(label, f.absent)
      return
    }
    const template = Array.isArray(v) && v.length === 1 && f?.one ? f.one : f?.template
    add(label, isSensitiveKey(name) ? "hidden" : template ? fill(template, v) : show(v))
  }
  for (const [name, f] of Object.entries(decl?.fields ?? {})) {
    if (name === decl?.subject) continue
    if (args && !Object.hasOwn(args, name)) { line(name, f, undefined); continue }
    if (args && !considered.includes(name)) continue
    line(name, f, args?.[name])
  }
  for (const name of considered) if (!shown.has(name)) line(name, undefined, args![name])
  const unlisted = names.length - considered.length
  add("Effect", decl?.effect === undefined ? undefined : quoted(decl.effect))
  add("Requested by", "sessionId" in input.requester
    ? `The agent in session ${input.requester.sessionId}${input.requesterOperator ? ` (operator ${oneLine(input.requesterOperator, 80)})` : ""}`
    : "The operator")
  add("Control", CONTROL_LABELS[input.control ?? "unknown"])
  add("State", input.state)
  if (notShown.length > 0 || unlisted > 0) {
    add("Not shown", [
      notShown.length > 0 ? `${enumerate(notShown)} (values hidden by the tool)` : "",
      unlisted > 0 ? `${unlisted} more argument${unlisted === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join("; "))
  }
  return { title, summary: title, sections: fitSections(sections) }
}

/** The card within the channels' caps: the daemon's own lines are kept whole, the rest is cut with a visible note. */
function fitSections(all: { title: string; text: string }[]): { title: string; text: string }[] {
  const size = (s: { title: string; text: string }): number => s.title.length + s.text.length
  const cut = (s: { title: string; text: string }): { title: string; text: string } =>
    PROTECTED.has(s.title) || s.text.length <= MAX_SECTION_CHARS ? s : { title: s.title, text: `${s.text.slice(0, MAX_SECTION_CHARS)}... (cut)` }
  const items = all.map(cut)
  let room = CARD_MAX_CHARS - 80 - items.filter(s => PROTECTED.has(s.title)).reduce((n, s) => n + size(s), 0)
  let slots = CARD_MAX_SECTIONS - 1 - items.filter(s => PROTECTED.has(s.title)).length
  let dropped = 0
  const kept = items.filter(s => {
    if (PROTECTED.has(s.title)) return true
    if (slots > 0 && size(s) <= room) { slots -= 1; room -= size(s); return true }
    dropped += 1
    return false
  })
  return dropped > 0 ? [...kept, { title: "Cut", text: `${dropped} more line${dropped === 1 ? "" : "s"} not shown: the card is too long` }] : kept
}
