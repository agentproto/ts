/**
 * The card an author declared for a workflow approval step (`metadata.agentproto.approvalCards.<step>`), turned into what the
 * engine's readable card takes: the same declaration a tool gives (`fields`) plus the values it names (`args`).
 *
 * What it never does:
 * - replace or hide what the daemon says (target, workflow, run, rule, responders, the step's prompt);
 * - let the author write a title of the daemon's: EVERY line it adds is marked as coming from the workflow, by a fixed prefix the
 *   daemon puts on the label, so no wording, language or look-alike letter in a label can pass for a daemon line;
 * - interpret a value (a value is printed as text, in the card builder's own quoting);
 * - cut or leave out anything in silence (what is cut says so, and says how much);
 * - keep a raw value (only one keyed fingerprint of the whole card leaves this file).
 *
 * The fingerprint (`cardDigest`) is an opaque, process-local value: it ties the request to the card it was opened with and is never
 * checked again by anything (there is no verification path), and it cannot be checked after a daemon restart, which closes the
 * request anyway.
 */

import { createHmac, randomBytes } from "node:crypto"
import type { ApprovalCardInput } from "@agentproto/workflow-runtime"
import { PREVIEW_MAX_STRING, REDACTED } from "../masked-preview.js"
import { argumentTitle, humanizeKey, readToolCardDecl, TOOL_CARD_METADATA_KEY, type ToolCardField } from "../readable-card.js"

/** Said next to a declared field whose reference did not resolve: the person must know what they are not seeing. */
export const VALUE_NOT_AVAILABLE = "value not available"
/** The mark of origin on every label the author's declaration adds. */
export const FROM_WORKFLOW = "From the workflow: "
export const OMITTED_LABEL = "Values not shown"

const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"])
const MAX_AUTHOR_TITLE = 120
const MAX_AUTHOR_EFFECT = 400
/** What a value shows before it is cut, kept under the card builder's own limit so its cut is not applied twice. */
const SHOWN_CHARS = 480
const SCAN_CHARS = 600
/** A key that lives and dies with this process: a request does not outlive it (the daemon closes it at start), so nothing needs to check the fingerprint later. */
const PROCESS_KEY = randomBytes(32)

/** What a token-shaped text looks like, whatever name it was given. The card hides these spans, in the card and in the preview. */
const SECRET_SHAPES: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bBasic\s+[A-Za-z0-9+/=]{12,}/gi,
  /\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/g,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:api[-_ ]?key|token|secret|passw(?:or)?d|credential)s?\s*[:=]\s*\S{6,}/gi,
]
export const maskSecrets = (text: string): string => SECRET_SHAPES.reduce((t, re) => t.replace(re, REDACTED), text)

export interface DeclaredCard {
  tool: { metadata: Record<string, unknown> }
  /** The declared values by their internal names (`declared:<name>`), ready to merge into the request's arguments. */
  args: Record<string, string>
  /** Values the declaration names that the runtime did not hand over (it keeps a bounded number): the card says how many. */
  omitted: number
  /** One keyed fingerprint of the whole declaration and of every resolved value, before any masking or cutting. */
  digest: string
}

/** Stable text of a value: keys sorted, so the same card gives the same text. */
function canon(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null"
  if (Array.isArray(v)) return `[${v.map(canon).join(",")}]`
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).sort().map(k => `${JSON.stringify(k)}:${canon(o[k])}`).join(",")}}`
}

/** What is shown of a value: secret-shaped spans hidden, a long one cut to `room` characters with its TRUE length. */
function shown(value: string, room = SHOWN_CHARS): string {
  const masked = maskSecrets(value.slice(0, SCAN_CHARS))
  if (value.length <= room) return value.length <= SCAN_CHARS ? masked : maskSecrets(value)
  const mark = `... (${value.length} chars)`
  return `${masked.slice(0, Math.max(0, room - mark.length))}${mark}`
}

const PLACE = /\{(count|items|value)\}/g
/** The longest template text shown; a longer one is cut and says so. */
const TEMPLATE_MAX = 120

/**
 * The text of a templated value, cut ONCE, so the card's own limit never cuts it again and the length it names is the value's:
 * the template is bounded, the room for the value is what is left after its fixed text (shared by every `{value}` / `{items}`),
 * the value is cut to that room with its true length, then the filled text is masked as a whole.
 */
function filled(template: string, value: string): string {
  const cut = template.length > TEMPLATE_MAX ? `${template.slice(0, TEMPLATE_MAX)}... (template cut, ${template.length} characters): {value}` : template
  let places = 0
  const fixed = cut.replace(PLACE, (_m, k: string) => { if (k !== "count") places += 1; return k === "count" ? "1" : "" }).length
  const room = places === 0 ? 0 : Math.floor((PREVIEW_MAX_STRING - fixed) / places)
  const text = places === 0 ? "" : shown(value, Math.min(SHOWN_CHARS, room))
  const out = cut.replace(PLACE, (_m, k: string) => (k === "count" ? "1" : text))
  // A template that leaves no room for the value (or says nothing of it) is dropped: the value alone, and the card says so.
  if (places === 0) return maskSecrets(out)
  if (room < 24 || out.length > PREVIEW_MAX_STRING) return `${shown(value, PREVIEW_MAX_STRING - 40)} (template not used)`
  return maskSecrets(out)
}

/** The author's own sentence: hidden spans, and a cut says it was cut and how long it was. */
function sentence(text: string, max: number): string {
  const t = maskSecrets(text)
  return t.length > max ? `${t.slice(0, max)}... (cut, ${text.length} characters)` : t
}

export function declaredCard(card: ApprovalCardInput | undefined): DeclaredCard | undefined {
  if (card === undefined) return undefined
  const decl = readToolCardDecl({ [TOOL_CARD_METADATA_KEY]: card.declaration })
  const names = Object.keys(card.args).filter(n => !FORBIDDEN.has(n))
  const fields: Record<string, ToolCardField> = Object.create(null)
  const args: Record<string, string> = Object.create(null)
  // The author's values live in their own namespace: no name an author picks can reach the daemon-written lines (title, effect, omitted).
  const key = (n: string): string => `declared:arg:${n}`
  const label = (text: string): string => `${FROM_WORKFLOW}${maskSecrets(text)}`
  // What the runtime did not hand over is counted first, so no pressure on the card's room drops it. It is the daemon's own sentence
  // (no author text in it), and the author's labels all carry the mark, so none can imitate this one.
  const omittedCount = card.omitted ?? 0
  if (omittedCount > 0) {
    fields["declared:omitted"] = { label: OMITTED_LABEL }
    args["declared:omitted"] = `${omittedCount} more value${omittedCount === 1 ? "" : "s"} named by the workflow, not shown`
  }
  // Title and effect are the author's words, shown as such and never in place of the daemon's.
  if (decl?.title !== undefined) {
    fields["declared:title"] = { label: label("title") }
    args["declared:title"] = sentence(decl.title, MAX_AUTHOR_TITLE)
  }
  if (decl?.effect !== undefined) {
    fields["declared:effect"] = { label: label("effect") }
    args["declared:effect"] = sentence(decl.effect, MAX_AUTHOR_EFFECT)
  }
  // The `subject` of a tool card is shown under a daemon title ("On"); here it is only the first of the author's own lines.
  const ordered = decl?.subject !== undefined && names.includes(decl.subject) ? [decl.subject, ...names.filter(n => n !== decl.subject)] : names
  // Every value the author named is shown, with the field they wrote for it or a plain one (its name, humanised), under the mark.
  for (const n of ordered) {
    const written = decl?.fields !== undefined && Object.hasOwn(decl.fields, n) ? decl.fields[n]! : {}
    const a = card.args[n]!
    const field: ToolCardField = { label: label(written.label ?? humanizeKey(n)) }
    if (written.absent !== undefined) field.absent = maskSecrets(written.absent)
    if (written.hidden === true) {
      // Said under the author's own name and the mark; the value itself never reaches the card.
      args[key(n)] = "hidden by the workflow's declaration"
    } else if (!a.available) {
      field.absent = VALUE_NOT_AVAILABLE // never omitted in silence: the field is there and says it has no value
    } else {
      // The template is filled here, and the final text is what gets masked: a token shape split between the template and the value is caught too.
      args[key(n)] = written.template !== undefined && a.value !== "" ? filled(written.template, a.value) : shown(a.value)
    }
    fields[key(n)] = field
  }
  const omitted = omittedCount
  if (Object.keys(fields).length === 0 && omitted === 0) return undefined
  const metadata: Record<string, unknown> = { [TOOL_CARD_METADATA_KEY]: { fields } }
  // One fingerprint of the whole: the author's declaration as read, each value as resolved (whole, not as shown) and how many were
  // left out. It is keyed with a secret of this process, so nobody can test a guessed secret against it, and it carries no per-value part.
  const resolved = Object.fromEntries(names.map(n => [n, card.args[n]!.available ? (card.args[n] as { value: string }).value : null]))
  const digest = createHmac("sha256", PROCESS_KEY).update(canon({ declaration: card.declaration, values: resolved, omitted })).digest("hex")
  return { tool: { metadata }, args, omitted, digest }
}

/**
 * The daemon's own argument lines (the step's prompt, the responders it enforces, the declared approvers) are declared FIRST, with the
 * very title they have without an author's card. The card builder serves its declared lines in order and drops the last ones when the
 * card is full, so the author's fields can only take what these leave: they never push the question or the responders out.
 * The author's keys all start with `declared:`, so none can take one of these.
 */
export function withDaemonFirst(metadata: Record<string, unknown>, daemonNames: readonly string[]): Record<string, unknown> {
  const own = (metadata[TOOL_CARD_METADATA_KEY] as { fields?: Record<string, ToolCardField> } | undefined)?.fields ?? {}
  const fields: Record<string, ToolCardField> = Object.create(null)
  for (const n of daemonNames) fields[n] = { label: argumentTitle(n) }
  for (const [n, f] of Object.entries(own)) fields[n] = f
  return { ...metadata, [TOOL_CARD_METADATA_KEY]: { ...(metadata[TOOL_CARD_METADATA_KEY] as object), fields } }
}
