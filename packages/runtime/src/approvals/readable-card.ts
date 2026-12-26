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
import { byRequester } from "./requester.js"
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
const RESERVED = new Set(["type", "tool", "why", "on", "effect", "read as", "requested by", "control", "state", "not shown", "cut"])

/** Format characters (zero width, bidi marks and overrides) never reach the card from a caller. */
export const stripFormat = (t: string): string => t.replace(/\p{Cf}/gu, "")
const normTitle = (t: string): string => stripFormat(t).normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase()
export const oneLine = (t: string, max = MAX_NAME_CHARS): string => {
  const flat = stripFormat(t).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}
/** A name the card may humanise into a title: plain ASCII only, so no look-alike letter can imitate a daemon title. */
const PLAIN_NAME = /^[A-Za-z0-9 _.\-]+$/

/** A value from the caller as card text: the lines after the first are quoted, so none can pass for a line of the card. */
function quoted(raw: string): string {
  const text = stripFormat(raw).replace(/[\u0000-\u0008\u000e-\u001f\u007f-\u0084\u0086-\u009f]/g, "")
  const lines = text.split(NEWLINES)
  return lines.length === 1 ? text : [lines[0]!, ...lines.slice(1).map(l => (l === "" ? ">" : `> ${l}`))].join("\n")
}

/** "a", "a and b", "a, b and c". */
function enumerate(items: readonly string[]): string {
  if (items.length <= 1) return items.join("")
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`
}

/** The title a plain argument gets in the card: a plain name is humanised, any other shows as `Argument "<name>"`. */
export function argumentTitle(name: string): string {
  return PLAIN_NAME.test(name) ? humanizeKey(name) : `Argument "${oneLine(name)}"`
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
    return flat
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

/** One pass with a replacer function: a value holding `$&`, `$$` or `{value}` is printed as it is, never interpreted. */
function fill(template: string, v: unknown): string {
  const list = Array.isArray(v) ? { text: listText(v.slice(0, LIST_SHOWN).map(x => show(x, 1)), v.length), count: v.length } : undefined
  const parts: Record<string, string> = { count: String(list ? list.count : 1), items: list ? list.text : show(v), value: show(v) }
  return template.replace(/\{(count|items|value)\}/g, (_m, key: string) => parts[key]!)
}

export interface ReadableCardInput {
  /** The record title, used when the tool declares none. */
  title: string
  target?: string
  category: ApprovalCategory
  categoryVerified: boolean
  reason?: ApprovalReason
  /** The question stands in for a notice the daemon could not write. */
  noticeUnwritable?: true
  /** The command a rule read in the call, already masked and cut (`readingText`). */
  readAs?: string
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

/** How firmly a line stays on the card: the daemon's own lines are never cut, the tool's own lines yield only to them. */
type Tier = "daemon" | "declared" | "argument"
interface CardLine { title: string; text: string; tier: Tier }

const MAX_EFFECT_CHARS = 400
/** Room kept for the one `Cut` line, whose text is bounded to fit it. */
const CUT_RESERVE = 320
const CUT_MAX_CHARS = CUT_RESERVE - 20
const NOT_SHOWN_MAX_CHARS = 300

export function buildReadableCard(input: ReadableCardInput): ReadableCard {
  const decl = readToolCardDecl(input.tool?.metadata)
  const title = oneLine(decl?.title ?? input.title, 120)
  const lines: CardLine[] = []
  const add = (tier: Tier, t: string, body: string | undefined): void => {
    if (body !== undefined && body !== "") lines.push({ title: t, text: body, tier })
  }
  const daemon = (t: string, body: string | undefined): void => add("daemon", t, body)

  // A title the daemon keeps, or one a declared field already uses, is never lent to an argument.
  const used = new Set<string>(RESERVED)
  for (const f of Object.values(decl?.fields ?? {})) if (f.label) used.add(normTitle(f.label))
  const titled = (label: string, name: string, declared: boolean): string => {
    const clean = oneLine(label, 80)
    const n = normTitle(clean)
    if (n === "" || (declared ? RESERVED.has(n) : used.has(n))) return `Argument "${oneLine(name)}"`
    used.add(n)
    return clean
  }

  const space = input.target === undefined ? undefined : parseTargetId(input.target)?.space
  const what = space !== undefined && Object.hasOwn(SPACE_LABELS, space) ? SPACE_LABELS[space] : undefined
  const category = CATEGORY_LABELS[input.category] + (input.categoryVerified ? "" : " (not verified)")
  daemon("Type", what ? `${category} · ${what}` : category)
  // The tool and its owner come from the daemon's data, never from the declaration.
  const parsedTarget = input.target === undefined ? undefined : parseTargetId(input.target)
  const toolName = oneLine(parsedTarget?.name ?? input.tool?.name ?? "", 80)
  const from = input.source === undefined ? undefined : oneLine(input.source.id, 80)
  if (toolName !== "") daemon("Tool", `${toolName}${from ? `, from ${from}${input.source!.verified ? "" : " (not verified)"}` : ""}`)
  if (input.noticeUnwritable) daemon("Why", "This call would have run with a notice for you, and the notice could not be written")
  else if (input.reason === "declared-default") daemon("Why", `${from ?? "The tool"} asks for approval by default`)
  else daemon("Why", REASON_LABELS[input.reason ?? "unknown"])
  daemon("Read as", input.readAs)

  const args = isRecord(input.args) ? input.args : undefined
  const notShown: string[] = []
  const declaredNames = new Set<string>([...Object.keys(decl?.fields ?? {}), ...(decl?.subject ? [decl.subject] : [])])
  // The subject and the declared fields are read from the real arguments, whatever their position or how many others there are.
  if (decl?.subject && args && !isEmpty(args[decl.subject])) {
    add("declared", "On", isSensitiveKey(decl.subject) ? "hidden" : quoted(show(args[decl.subject])))
  }
  for (const [name, f] of Object.entries(decl?.fields ?? {})) {
    if (name === decl?.subject) continue
    const v = args && Object.hasOwn(args, name) ? args[name] : undefined
    if (f.hidden) {
      if (!isEmpty(v)) notShown.push(oneLine(name))
      continue
    }
    const label = titled(f.label ?? humanizeKey(name), name, true)
    if (isEmpty(v)) {
      // Sent empty with nothing declared for it is still shown: an empty list can mean "everything". Not sent stays unlisted.
      if (f.absent !== undefined) add("declared", label, quoted(f.absent))
      else if (v !== undefined) add("declared", label, "(empty)")
      continue
    }
    const template = Array.isArray(v) && v.length === 1 && f.one ? f.one : f.template
    add("declared", label, isSensitiveKey(name) ? "hidden" : quoted(template ? fill(template, v) : show(v)))
  }
  if (decl?.effect !== undefined) {
    const effect = decl.effect.length > MAX_EFFECT_CHARS ? `${decl.effect.slice(0, MAX_EFFECT_CHARS)}... (cut)` : decl.effect
    daemon("Effect", quoted(effect))
  }
  // The other arguments come last and take what room is left; the limit counts them alone.
  const others = args ? Object.keys(args).filter(n => !declaredNames.has(n)) : []
  for (const name of others.slice(0, MAX_ARGS)) {
    const v = args![name]
    if (v === undefined) continue
    // Only a plain ASCII name is humanised into a title; any other shows as `Argument "<name>"`.
    const label = PLAIN_NAME.test(name) ? titled(humanizeKey(name), name, false) : `Argument "${oneLine(name)}"`
    add("argument", label, isSensitiveKey(name) ? "hidden" : isEmpty(v) ? "(empty)" : quoted(show(v)))
  }
  const unlisted = Math.max(0, others.length - MAX_ARGS)
  daemon("Requested by", byRequester(input.requester, {
    session: r => `The agent in session ${r.sessionId}${input.requesterOperator ? ` (operator ${oneLine(input.requesterOperator, 80)})` : ""}`,
    operator: () => "The operator",
    appDevice: d => `A page of the app ${oneLine(d.appId, 80)} (key ${d.deviceId.slice(0, 12)}), not the operator`,
  }))
  daemon("Control", CONTROL_LABELS[input.control ?? "unknown"])
  daemon("State", input.state)
  if (notShown.length > 0 || unlisted > 0) {
    // Names are listed while they fit, then "and N more": the line stays short whatever the tool or the caller sends.
    const listed = notShown.slice(0, 6)
    const hiddenMore = notShown.length - listed.length
    const hidden = notShown.length > 0 ? `${hiddenMore > 0 ? `${listed.join(", ")} and ${hiddenMore} more` : enumerate(listed)} (values hidden by the tool)` : ""
    const line = [hidden, unlisted > 0 ? `${unlisted} more argument${unlisted === 1 ? "" : "s"}` : ""].filter(Boolean).join("; ")
    daemon("Not shown", line.length > NOT_SHOWN_MAX_CHARS ? `${line.slice(0, NOT_SHOWN_MAX_CHARS)}...` : line)
  }
  return { title, summary: title, sections: fitSections(lines) }
}

/**
 * The card within the channels' caps. The daemon's own lines (and the tool's effect) are kept whole; the
 * tool's declared lines come next; the other arguments take what room is left. What is cut is named.
 */
function fitSections(all: CardLine[]): { title: string; text: string }[] {
  const size = (s: CardLine): number => s.title.length + s.text.length
  const bounded = all.map(s => (s.tier === "daemon" || s.text.length <= MAX_SECTION_CHARS ? s : { ...s, text: `${s.text.slice(0, MAX_SECTION_CHARS)}... (cut)` }))
  let room = CARD_MAX_CHARS - CUT_RESERVE - bounded.filter(s => s.tier === "daemon").reduce((n, s) => n + size(s), 0)
  let slots = CARD_MAX_SECTIONS - 1 - bounded.filter(s => s.tier === "daemon").length
  const kept = new Set<CardLine>()
  for (const tier of ["daemon", "declared", "argument"] as const) {
    for (const s of bounded) {
      if (s.tier !== tier) continue
      if (tier === "daemon") { kept.add(s); continue }
      if (slots > 0 && size(s) <= room) { slots -= 1; room -= size(s); kept.add(s) }
    }
  }
  const out = bounded.filter(s => kept.has(s))
  const dropped = bounded.filter(s => !kept.has(s))
  if (dropped.length === 0) return out.map(({ title, text }) => ({ title, text }))
  const declared = dropped.filter(s => s.tier === "declared").map(s => oneLine(s.title, 30))
  const named = declared.slice(0, 4)
  const extra = dropped.length - named.length
  const text = [
    named.length > 0 ? `${enumerate(named)} (declared by the tool)` : "",
    extra > 0 ? `${extra} more line${extra === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join("; ")
  const note = `${text} not shown: the card is too long`
  return [...out.map(({ title, text }) => ({ title, text })), { title: "Cut", text: note.length > CUT_MAX_CHARS ? `${note.slice(0, CUT_MAX_CHARS)}...` : note }]
}
