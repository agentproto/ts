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
 */

import { parseTargetId } from "../permissions/target-id.js"
import type { ApprovalCategory, ApprovalControl, ApprovalReason, ApprovalSource } from "./classification.js"
import { isSensitiveKey, maskedPreview, REDACTED } from "./masked-preview.js"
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

function scalarText(v: unknown): string {
  if (v === REDACTED) return "hidden"
  if (typeof v === "boolean") return v ? "yes" : "no"
  return String(v)
}

/** One value as a sentence fragment, never as JSON. */
function valueText(v: unknown): string {
  if (Array.isArray(v)) {
    const shown = v.slice(0, 8).map(valueText)
    return enumerate(v.length > 8 ? [...shown, `${v.length - 8} more`] : shown)
  }
  if (isRecord(v)) {
    const parts = Object.entries(v).slice(0, 8).map(([k, x]) => `${humanizeKey(k).toLowerCase()}: ${isRecord(x) || Array.isArray(x) ? "(details)" : scalarText(x)}`)
    return parts.join(", ")
  }
  return scalarText(v)
}

const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0) || (isRecord(v) && Object.keys(v).length === 0)

function fill(template: string, v: unknown): string {
  const list = Array.isArray(v) ? v.map(valueText) : undefined
  return template
    .replaceAll("{count}", String(list ? list.length : 1))
    .replaceAll("{items}", list ? enumerate(list) : valueText(v))
    .replaceAll("{value}", valueText(v))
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
  tool?: { name: string; description?: string; metadata?: Record<string, unknown> }
  /** The real arguments of the call (masked here). */
  args?: unknown
  /** The derived state, when the caller wants it on the card. */
  state?: string
}

export interface ReadableCard {
  title: string
  summary: string
  sections: { title: string; text: string }[]
}

const sourceName = (s: ApprovalSource | undefined): string | undefined => s?.id

export function buildReadableCard(input: ReadableCardInput): ReadableCard {
  const decl = readToolCardDecl(input.tool?.metadata)
  const title = decl?.title ?? input.title
  const sections: { title: string; text: string }[] = []
  const add = (t: string, body: string | undefined): void => {
    if (body !== undefined && body !== "") sections.push({ title: t, text: body })
  }

  const space = input.target === undefined ? undefined : parseTargetId(input.target)?.space
  const what = space === undefined ? undefined : SPACE_LABELS[space]
  const category = CATEGORY_LABELS[input.category] + (input.categoryVerified ? "" : " (not verified)")
  add("Type", what ? `${category} · ${what}` : category)
  const from = sourceName(input.source)
  if (input.reason === "declared-default") add("Why", `${from ?? "The tool"} asks for approval by default`)
  else add("Why", REASON_LABELS[input.reason ?? "unknown"])

  const args = isRecord(input.args) ? (maskedPreview(input.args) as Record<string, unknown>) : undefined
  if (decl?.subject && args && !isEmpty(args[decl.subject])) add("On", valueText(args[decl.subject]))
  const declared = decl?.fields ?? {}
  const shown = new Set<string>(decl?.subject ? [decl.subject] : [])
  const line = (name: string, f: ToolCardField | undefined, v: unknown): void => {
    shown.add(name)
    if (f?.hidden) return
    const label = f?.label ?? humanizeKey(name)
    if (isEmpty(v)) {
      if (f?.absent !== undefined) add(label, f.absent)
      return
    }
    const template = Array.isArray(v) && v.length === 1 && f?.one ? f.one : f?.template
    add(label, template ? fill(template, v) : isSensitiveKey(name) ? "hidden" : valueText(v))
  }
  for (const [name, f] of Object.entries(declared)) if (name !== decl?.subject) line(name, f, args?.[name])
  if (args) for (const [name, v] of Object.entries(args)) if (!shown.has(name)) line(name, undefined, v)

  add("Effect", decl?.effect)
  add("Requested by", "sessionId" in input.requester ? `The agent in session ${input.requester.sessionId}` : "The operator")
  add("Control", CONTROL_LABELS[input.control ?? "unknown"])
  add("State", input.state)
  return { title, summary: title, sections }
}
