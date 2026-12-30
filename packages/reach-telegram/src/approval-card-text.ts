/**
 * The text of a Telegram approval card, as Telegram HTML (`parse_mode: HTML`).
 *
 * Everything that comes from the approval is escaped. Markdown in a summary,
 * a conventional section (headings, bold, code, links, tables) is turned into
 * HTML. Additional fields are rendered as literal text.
 *
 * The card carries the complete request when it fits. A compact card
 * announces its cuts and directs the reader to the approval page ("Voir").
 *
 * When no approval page exists (`approvals.uiBaseUrl` unset), a card must not
 * point at one: `describeApprovalMessages` renders the whole request instead,
 * as successive messages closed by a decision card, with a cap on the number
 * of messages and an honest notice for whatever is left out.
 */

import {
  attachmentNameOf,
  hasPreviewConventionKeys,
  readablePreview,
  readableValue,
  visiblePreviewText,
  type ReadablePreview,
} from "@agentproto/reach/preview"

import type { BridgeApprovalRecord } from "./host.js"

// Telegram rejects text over 4096 characters (counted after the HTML is
// parsed). The body leaves room for the outcome line appended on close.
export const MAX_BODY_CHARS = 3800
const MAX_FIELD_CHARS = 3000
// Caps for the `{ summary, sections, links }` preview convention, the same
// ones the session-chat approval page applies.
const MAX_SUMMARY_CHARS = 600
const MAX_CARD_TITLE_CHARS = 300
const MAX_KIND_CHARS = 100
const MAX_LABEL_CHARS = 120
const MAX_LINKS = 20
const MAX_URL_CHARS = 2048
const MAX_LINKS_CHARS = 1200
// Compact card (a preview that carries the convention): a notification, the
// full text lives on the approval page.
export const MAX_COMPACT_CHARS = 1800
const COMPACT_SECTION_CHARS = 280
const COMPACT_MAX_SECTIONS = 5
const COMPACT_EXTRA_VALUE_CHARS = 40
const COMPACT_MAX_EXTRAS = 6
/** Room kept for one cut notice when sharing the card between texts. */
const NOTICE_RESERVE = 90
/** The most messages one full-text fallback may send, the decision card
 *  included. A pathological preview must not flood the chat: whatever goes
 *  past the cap is counted and announced on the decision card instead. */
const MAX_FALLBACK_MESSAGES = 8

/** One line of the card's Attachments block. */
export interface AttachmentLine {
  name: string
  /** Set when the file was sent as a Telegram document or photo. */
  sent?: { size: string }
  /** Set when it was not: why. */
  problem?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

/** Bold, inline code and https links of one already-escaped line. A link text
 *  never spans a tag, so the tags produced here are always properly nested. */
function inlineHtml(escaped: string, heading = false): string {
  return escaped
    .split(/(`[^`\n]+`)/)
    .map(part => {
      if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return `<code>${part.slice(1, -1)}</code>`
      return part
        .replace(/\*\*([^*\n]+)\*\*/g, heading ? "$1" : "<b>$1</b>")
        .replace(
          /\[([^\]\n<>]+)\]\((https:\/\/[^\s)<>]+)\)/g,
          (_, label: string, url: string) => `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`,
        )
    })
    .join("")
}

const TABLE_RULE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/

/** Markdown or plain text to Telegram HTML. Plain text comes out unchanged
 *  apart from the escaping. */
export function textToHtml(text: string): string {
  const out: string[] = []
  let fence: { width: number; lines: string[] } | undefined
  for (const line of visiblePreviewText(text.replace(/\r\n?/g, "\n")).split("\n")) {
    const marker = /^\s*(`{3,})(.*)$/.exec(line)
    if (marker && (!fence || marker[1]!.length >= fence.width)) {
      const suffix = marker[2]!
      if (fence) {
        if (fence.lines.length > 0) out.push(`<pre>${fence.lines.join("\n")}</pre>`)
        if (suffix.trim() !== "") out.push(escapeHtml(suffix))
        fence = undefined
      } else {
        fence = { width: marker[1]!.length, lines: suffix.trim() === "" ? [] : [escapeHtml(suffix)] }
      }
      continue
    }
    if (fence) {
      fence.lines.push(escapeHtml(line))
      continue
    }
    // A table separator or a horizontal rule: layout only.
    if (TABLE_RULE.test(line)) continue
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line)
    if (heading) {
      out.push(`<b>${inlineHtml(escapeHtml(heading[1]!.replace(/\s+#+\s*$/, "")), true)}</b>`)
      continue
    }
    const row = /^\s*\|(.*)\|\s*$/.exec(line)
    const body = row
      ? row[1]!
          .split("|")
          .map(cell => cell.trim())
          .join(" | ")
      : line.replace(/^\s*>\s?/, "").replace(/^(\s*)\*\s+/, "$1- ")
    out.push(inlineHtml(escapeHtml(body)))
  }
  if (fence && fence.lines.length > 0) out.push(`<pre>${fence.lines.join("\n")}</pre>`)
  return out
    .join("\n")
    .split(/(<pre>[\s\S]*?<\/pre>)/g)
    .map((part, index) => index % 2 === 0 ? part.replace(/\n{3,}/g, "\n\n") : part)
    .join("")
    .replace(/^\n+|\n+$/g, "")
}

/** The card as plain text: what is sent when Telegram refuses the HTML. */
export function htmlToPlain(html: string): string {
  return html
    .replace(/<a href="([^"]*)">([^<]*)<\/a>/g, (_, url: string, label: string) =>
      label === url ? url : `${label}: ${url}`,
    )
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
}

/** Length Telegram counts: the text once the tags are parsed away. */
function visibleLength(html: string): number {
  return html
    .replace(/<[^>]+>/g, "")
    .replace(/&(lt|gt|quot|amp);/g, "x").length
}

interface Cut {
  text: string
  /** Characters of the original left out of `text`. */
  hidden: number
}

/** Keep at most `max` characters, ending on a line or word boundary when one
 *  is close, and never in the middle of a surrogate pair. */
export function cutText(text: string, max: number): Cut {
  if (text.length <= max) return { text, hidden: 0 }
  if (max <= 0) return { text: "", hidden: text.length }
  let end = max
  const floor = Math.floor(max * 0.8)
  const newline = text.lastIndexOf("\n", end)
  const space = text.lastIndexOf(" ", end)
  if (newline >= floor) end = newline
  else if (space >= floor) end = space
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end--
  const kept = text.slice(0, end).replace(/\s+$/, "")
  return { text: kept, hidden: text.length - kept.length }
}

export function cutNoticeText(hidden: number): string {
  return `[cut here: ${hidden} more characters. Full text on the approval page ("Voir").]`
}

/** True when a card text announces that part of the request lives on the
 *  approval page: a cut, or sections, links or details left off. The notice
 *  vocabulary is this module's, so is its detection. Such a card must carry a
 *  link to the page (the "Voir" button), or not be sent at all. */
export function promisesApprovalPage(html: string): boolean {
  return /<i>(?:\[cut here:|[^<]*more (?:details|sections|links) on the approval page|Part of this request is missing)/.test(html)
}

function notice(cut: Cut): string {
  return cut.hidden > 0 ? `<i>${escapeHtml(cutNoticeText(cut.hidden))}</i>` : ""
}

/** `text` as HTML, followed by the cut notice when it was cut. */
function cutHtml(cut: Cut, inline = false): string {
  const html = textToHtml(cut.text)
  const mark = notice(cut)
  if (!mark) return html
  return html ? `${html}${inline ? " " : "\n"}${mark}` : mark
}

/** Water-filling split of `budget` over the texts: a short text keeps its
 *  full length, the long ones share what is left equally. */
function splitBudget(lengths: readonly number[], budget: number): number[] {
  const order = lengths.map((length, index) => ({ length, index })).sort((a, b) => a.length - b.length)
  const alloc: number[] = lengths.map(() => 0)
  let left = Math.max(0, budget)
  order.forEach(({ length, index }, i) => {
    const share = Math.floor(left / (order.length - i))
    alloc[index] = Math.min(length, share)
    left -= alloc[index]!
  })
  return alloc
}

/** Share `room` characters between the texts, keeping room for the notice of
 *  each one that has to be cut. */
function fitTexts(texts: readonly string[], room: number): Cut[] {
  const lengths = texts.map(t => t.length)
  let alloc = splitBudget(lengths, room)
  const cuts = lengths.filter((length, i) => length > alloc[i]!).length
  if (cuts > 0) alloc = splitBudget(lengths, room - cuts * NOTICE_RESERVE)
  return texts.map((t, i) => cutText(t, alloc[i]!))
}

interface ConventionPart {
  text: string
  plain?: true
}

interface ConventionPreview {
  summary: string | undefined
  sections: Array<{ title: string; parts: ConventionPart[] }>
  links: string[]
  moreLinks: number
  rest: string[]
}

/** A presentation preference is consumed by the bridge. Other values are content. */
function withoutPresentation(preview: unknown): unknown {
  if (!isRecord(preview) || (preview.presentation !== "native" && preview.presentation !== "webview")) return preview
  const { presentation: _preference, ...others } = preview
  return Object.keys(others).length > 0 ? others : undefined
}

function clipLabel(value: string, max: number): string {
  return value.length > max ? `${cutText(value, max).text}...` : value
}

const labelText = (key: string): string => visiblePreviewText(key, true) || '""'

/** One field, with any nested fields rendered by the same walker. */
function fieldText(key: string, value: unknown, onLoss: () => void): string {
  const { text } = readableValue(value, onLoss)
  return text.includes("\n") ? `${labelText(key)}:\n  ${text.replace(/\n/g, "\n  ")}` : `${labelText(key)}: ${text}`
}

/** Render the fields the layout did not consume, in the order they were written. */
function remainingFields(item: Record<string, unknown>, used: ReadonlySet<string>, onLoss: () => void): string[] {
  return Object.entries(item).flatMap(([key, value]) => used.has(key) ? [] : [fieldText(key, value, onLoss)])
}

function linkHtml(label: string, url: string): string {
  const href = escapeHtml(url).replace(/"/g, "&quot;")
  return `<a href="${href}">${escapeHtml(label)}</a>`
}

function canLink(url: unknown): url is string {
  if (typeof url !== "string" || url.length > MAX_URL_CHARS || visiblePreviewText(url, true) !== url || /\s/u.test(url)) return false
  try {
    return new URL(url).protocol === "https:"
  } catch {
    return false
  }
}

/** Keep the conventional layout and walk the remaining fields as literal text. */
function readConvention(preview: Record<string, unknown>, full = false, onLoss: () => void = () => {}): ConventionPreview | undefined {
  if (!hasPreviewConventionKeys(preview)) return undefined
  const summary = typeof preview.summary === "string" ? preview.summary : undefined
  const sectionsRaw = Array.isArray(preview.sections) ? preview.sections : undefined
  const linksRaw = Array.isArray(preview.links) ? preview.links : undefined
  const used = new Set<string>()
  if (summary !== undefined) used.add("summary")
  if (sectionsRaw) used.add("sections")
  if (linksRaw) used.add("links")

  const sections = Array.from(sectionsRaw ?? [], item => {
    if (!isRecord(item)) return { title: "Section", parts: [{ text: readableValue(item, onLoss).text, plain: true as const }] }
    const fields = new Set<string>()
    const title = typeof item.title === "string" ? labelText(item.title) : "Section"
    if (typeof item.title === "string") fields.add("title")
    const bodyKey = typeof item.title === "string"
      ? typeof item.body === "string" ? "body" : typeof item.text === "string" ? "text" : undefined
      : undefined
    const parts: ConventionPart[] = []
    if (bodyKey) {
      const body = item[bodyKey] as string
      fields.add(bodyKey)
      if (bodyKey === "body" && item.text === body) fields.add("text")
      parts.push({ text: visiblePreviewText(body.replace(/\r\n?/g, "\n")) })
    }
    const rest = remainingFields(item, fields, onLoss)
    if (rest.length || (parts.length === 0 && fields.size === 0)) {
      parts.push({ text: rest.length ? rest.join("\n") : readableValue(item, onLoss).text, plain: true })
    }
    return { title, parts }
  })

  const links: string[] = []
  let moreLinks = 0
  let linkChars = 0
  for (const item of linksRaw ?? []) {
    const link = isRecord(item) && typeof item.label === "string" && item.label.trim() !== "" && canLink(item.url)
      ? { item, label: labelText(item.label), url: item.url }
      : undefined
    const extras = link ? remainingFields(link.item, new Set(["label", "url"]), onLoss) : []
    const html = link
      ? [linkHtml(link.label, link.url), ...extras.map(escapeHtml)].join("\n")
      : escapeHtml(readableValue(item, onLoss).text)
    const size = link ? link.label.length + link.url.length + extras.reduce((length, part) => length + part.length + 1, 0) : visibleLength(html)
    if (!full && (links.length >= MAX_LINKS || linkChars + size > MAX_LINKS_CHARS)) {
      moreLinks++
      continue
    }
    linkChars += size
    links.push(html)
  }
  return { summary, sections, links, moreLinks, rest: remainingFields(preview, used, onLoss) }
}

/** Replace the attachment name already shown by the transfer status, leaving
 * each attachment's additional fields in the preview. */
function withAttachmentDetails(preview: unknown, shownNames: readonly string[]): unknown {
  if (shownNames.length === 0 || !isRecord(preview) || !Array.isArray(preview.attachments)) return preview
  const { attachments, ...rest } = preview
  const details = attachments.flatMap(item => {
    if (typeof item === "string") return shownNames.includes(item) ? [] : [item]
    if (!isRecord(item)) return [item]
    const name = attachmentNameOf(item)
    if (name === undefined || !shownNames.includes(name)) return [item]
    const key = ["name", "filename", "fileName"].find(key => name !== undefined && item[key] === name)
    const fields = Object.fromEntries(Object.entries(item).filter(([field]) => field !== key))
    return Object.keys(fields).length > 0 ? [{ [key ?? "file"]: name ?? "(unnamed)", ...fields }] : []
  })
  if (details.length > 0) return { ...rest, attachments: details }
  return Object.keys(rest).length > 0 ? rest : undefined
}

/** The names of files that are on the approval page but were not sent. */
export interface FileNames {
  names: readonly string[]
  /** Names past the cap. */
  more?: number
}

/** `page`: the names are on the approval page. `chat`: no page exists, the
 *  files were not sent into the chat either, the names are all the reader
 *  gets. */
function filesBlock(files: FileNames, pointer: "page" | "chat" = "page"): string | undefined {
  if (files.names.length === 0) return undefined
  const names = files.names.map(n => escapeHtml(clipLabel(labelText(n), MAX_LABEL_CHARS)))
  if (files.more && files.more > 0) names.push(`+${files.more} more`)
  return `Files: ${names.join(", ")} (${pointer === "page" ? "on the approval page" : "not sent here"})`
}

function attachmentsBlock(attachments: readonly AttachmentLine[]): string | undefined {
  if (attachments.length === 0) return undefined
  const lines = attachments.map(a =>
    a.sent
      ? `${escapeHtml(labelText(a.name))} (${escapeHtml(a.sent.size)}), sent above`
      : `${escapeHtml(labelText(a.name))}: <b>NOT attached</b>, ${escapeHtml(labelText(a.problem ?? "not sent"))}`,
  )
  return `<b>Attachments</b>\n${lines.join("\n")}`
}

function headHtml(record: BridgeApprovalRecord): string {
  const title = clipLabel(labelText(record.title), MAX_CARD_TITLE_CHARS)
  return `<b>Approval needed: ${escapeHtml(title)}</b>\nKind: ${escapeHtml(clipLabel(labelText(record.kind), MAX_KIND_CHARS))}`
}

/** The card for a request that MUST be reviewed on the approval page when no
 *  page address is configured: no decision is offered in the chat, only the
 *  instruction to open the page. Carries no content that could be mistaken for
 *  a reviewable request. */
export function pageRequiredNoticeHtml(record: BridgeApprovalRecord): string {
  return [
    headHtml(record),
    "<b>Cannot be decided from Telegram.</b>\nThis request has to be reviewed in full on the approval page, and no page address is configured (approvals.uiBaseUrl). Configure approvals.uiBaseUrl, or decide it on another channel.",
  ].join("\n\n") + `\n${cardTailHtml(record)}`
}

function conventionHtml(
  record: BridgeApprovalRecord,
  conv: ConventionPreview,
  attachments: string | undefined,
  tail: string,
  budget: number,
  onLoss: () => void,
): string {
  const summaryCut = cutText(conv.summary ?? "", MAX_SUMMARY_CHARS)
  const summary = conv.summary ? cutHtml(summaryCut) : undefined
  const extraParts: string[] = []
  for (const field of conv.rest) {
    if (extraParts.length >= COMPACT_MAX_EXTRAS || field.length > COMPACT_EXTRA_VALUE_CHARS * 2) continue
    extraParts.push(escapeHtml(field))
  }
  const moreExtras = conv.rest.length - extraParts.length
  const extras = extraParts.length > 0 ? [extraParts.join(extraParts.some(part => part.includes("\n")) ? "\n" : " · ")] : []
  if (moreExtras > 0) extras.push(`<i>+${moreExtras} more details on the approval page ("Voir").</i>`)

  const shown = conv.sections.slice(0, COMPACT_MAX_SECTIONS)
  const moreSections = conv.sections.length - shown.length

  const assemble = (bodies: readonly string[]): string => {
    const blocks: string[] = [headHtml(record)]
    if (summary) blocks.push(summary)
    let offset = 0
    for (const section of shown) {
      const title = `<b>${escapeHtml(section.title)}</b>`
      const parts = bodies.slice(offset, offset + section.parts.length).filter(Boolean)
      blocks.push([title, ...parts].join("\n"))
      offset += section.parts.length
    }
    if (moreSections > 0) blocks.push(`<i>${moreSections} more sections on the approval page ("Voir").</i>`)
    if (conv.links.length > 0 || conv.moreLinks > 0) {
      const lines = [...conv.links]
      if (conv.moreLinks > 0) lines.push(`<i>${conv.moreLinks} more links on the approval page ("Voir").</i>`)
      blocks.push(lines.join("\n"))
    }
    if (extras.length > 0) blocks.push(extras.join("\n"))
    if (attachments) blocks.push(attachments)
    return `${blocks.join("\n\n")}\n${tail}`
  }

  const parts = shown.flatMap(section => section.parts)
  const room = budget - visibleLength(assemble(parts.map(() => ""))) - parts.filter(part => part.text.length > 0).length
  const capped = parts.map(part => cutText(part.text, COMPACT_SECTION_CHARS))
  const cuts = fitTexts(capped.map(cut => cut.text), room)
    .map((cut, i) => ({ text: cut.text, hidden: cut.hidden + capped[i]!.hidden }))
  if (summaryCut.hidden || moreExtras || moreSections || conv.moreLinks || cuts.some(cut => cut.hidden)) onLoss()
  return assemble(cuts.map((cut, i) => {
    const html = parts[i]!.plain ? escapeHtml(cut.text) : textToHtml(cut.text)
    return [html, notice(cut)].filter(Boolean).join("\n")
  }))
}

interface PlainUnit {
  label?: string
  multiline: boolean
  text: string
}

function plainUnits(readable: ReadablePreview): PlainUnit[] {
  const units: PlainUnit[] = []
  for (const block of readable.blocks) {
    for (const field of block.fields) {
      units.push({
        ...(field.label !== undefined ? { label: field.label } : {}),
        multiline: field.multiline,
        text: field.value,
      })
    }
  }
  return units
}

/** The free-form preview as readable HTML (`label: value` lines, item blocks, paragraphs). */
function plainPreviewHtml(
  record: BridgeApprovalRecord,
  readable: ReadablePreview,
  attachments: string | undefined,
  tail: string,
  budget: number,
  onLoss: () => void,
): string {
  const hasSummary = readable.summary !== undefined
  const units: PlainUnit[] = hasSummary
    ? [{ multiline: true, text: readable.summary! }, ...plainUnits(readable)]
    : plainUnits(readable)

  const assemble = (bodies: readonly string[]): string => {
    const blocks: string[] = []
    let index = 0
    if (hasSummary) {
      blocks.push(bodies[0]!)
      index = 1
    }
    for (const block of readable.blocks) {
      const lines: string[] = []
      if (block.title !== undefined && block.title !== "") {
        lines.push(`<b>${escapeHtml(labelText(block.title))}</b>`)
      }
      for (const field of block.fields) {
        const body = bodies[index]!
        index += 1
        const label =
          field.label !== undefined ? `<b>${escapeHtml(labelText(field.label))}</b>` : undefined
        if (label === undefined) lines.push(body)
        else if (field.multiline) lines.push(`${label}:\n${body}`)
        else lines.push(`${label}: ${body}`)
      }
      if (lines.length > 0) blocks.push(lines.join("\n"))
    }
    let text = headHtml(record)
    if (blocks.length > 0) text += `\n${blocks.join("\n\n")}`
    if (attachments) text += `\n\n${attachments}`
    return `${text}\n${tail}`
  }

  const room = budget - visibleLength(assemble(units.map(() => "")))
  const capped = units.map(u => cutText(u.text, MAX_FIELD_CHARS))
  const cuts = fitTexts(
    capped.map(c => c.text),
    room,
  ).map((cut, i) => ({ text: cut.text, hidden: cut.hidden + capped[i]!.hidden }))
  if (cuts.some(cut => cut.hidden)) onLoss()
  return assemble(
    cuts.map((cut, i) => {
      const unit = units[i]!
      const html = i === 0 && hasSummary ? textToHtml(cut.text) : escapeHtml(cut.text)
      const mark = notice(cut)
      if (!mark) return html
      const inline = unit.label !== undefined && !unit.multiline && !cut.text.includes("\n")
      return html ? `${html}${inline ? " " : "\n"}${mark}` : mark
    }),
  )
}

interface CompactUnit {
  line: string
  /** Characters of the source this line leaves out (to count in the notice). */
  hidden: number
  /** Characters of the source this line represents. */
  source: number
}

/** The short card of a free-form preview too long for one message: the title, the
 *  summary, one title per item, and an honest count of what is left to the page. */
function compactFreePreviewHtml(
  record: BridgeApprovalRecord,
  readable: ReadablePreview,
  attachments: string | undefined,
  tail: string,
  budget: number,
  onLoss: () => void,
): string {
  const summaryCut = cutText(readable.summary ?? "", MAX_SUMMARY_CHARS)
  const summary = readable.summary ? cutHtml(summaryCut) : undefined
  const units: CompactUnit[] = []
  for (const block of readable.blocks) {
    const fieldsChars = block.fields.reduce(
      (sum, field) => sum + (field.label !== undefined ? field.label.length + 2 : 0) + field.value.length,
      0,
    )
    if (block.title !== undefined && block.title !== "") {
      const title = `<b>${escapeHtml(labelText(block.title))}</b>`
      units.push({ line: title, hidden: fieldsChars, source: block.title.length + fieldsChars })
      continue
    }
    for (const field of block.fields) {
      const label = field.label !== undefined ? labelText(field.label) : undefined
      const source = (label !== undefined ? label.length + 2 : 0) + field.value.length
      if (!field.multiline && field.value.length <= COMPACT_EXTRA_VALUE_CHARS * 2) {
        const line =
          label !== undefined
            ? `<b>${escapeHtml(label)}</b>: ${escapeHtml(field.value)}`
            : escapeHtml(field.value)
        units.push({ line, hidden: 0, source })
      } else if (label !== undefined) {
        units.push({ line: `<b>${escapeHtml(label)}</b>:`, hidden: field.value.length, source })
      } else {
        units.push({ line: "", hidden: field.value.length, source })
      }
    }
  }

  const assemble = (included: number, hidden: number): string => {
    const lines = units
      .slice(0, included)
      .map(u => u.line)
      .filter(line => line !== "")
    const blocks = [headHtml(record)]
    if (summary) blocks.push(summary)
    if (lines.length > 0) blocks.push(lines.join("\n"))
    if (hidden > 0) blocks.push(`<i>${escapeHtml(cutNoticeText(hidden))}</i>`)
    if (attachments) blocks.push(attachments)
    return `${blocks.join("\n\n")}\n${tail}`
  }

  let included = units.length
  let hidden = units.reduce((sum, u) => sum + u.hidden, 0)
  let html = assemble(included, hidden)
  while (included > 0 && visibleLength(html) > budget) {
    included -= 1
    const dropped = units[included]!
    hidden = hidden - dropped.hidden + dropped.source
    html = assemble(included, hidden)
  }
  if (visibleLength(html) > budget && hidden === 0) {
    // The fixed head/tail alone overflow: announce the whole body as left to the page.
    const bodyChars = units.reduce((sum, u) => sum + u.source, 0)
    hidden = Math.max(bodyChars, 1)
    html = assemble(0, hidden)
  }
  if (hidden || summaryCut.hidden) onLoss()
  return html
}

/** Who asked, said for each kind the daemon writes; one it does not know is never read as the operator. */
function requesterLine(by: BridgeApprovalRecord["requestedBy"] | undefined): string {
  if (by === undefined || by === null || typeof by !== "object") return "Requested by: unknown"
  // A session id is an internal handle; the reader gets who asked without it.
  if ("sessionId" in by) return "Requested by: an agent session"
  if ("appDevice" in by) return `Requested by a page of the app ${escapeHtml(by.appDevice.appId)} (key ${escapeHtml(by.appDevice.deviceId.slice(0, 12))}), not by the operator: refuse if you did not ask for it`
  if ("operator" in by) return "Requested by the operator"
  // A kind this card does not know: said as unknown, never as the operator.
  const unknown: never = by
  void unknown
  return "Requested by: unknown"
}

/** An ISO expiry as a person reads it, in the host machine's time zone with its
 *  abbreviation; an unparseable one stays as written. */
export function humanExpiry(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).format(date)
}

/** The footer every card ends with: who asked, and when it expires. */
function cardTailHtml(record: BridgeApprovalRecord): string {
  const by = record.requestedBy
  const footer = ["", requesterLine(by)]
  if (record.expiresAt) footer.push(`Expires: ${escapeHtml(humanExpiry(record.expiresAt))}`)
  return footer.join("\n")
}

/**
 * The card for one approval, as Telegram HTML whose parsed text is at most
 * `MAX_BODY_CHARS` characters. `attachments` are the lines of the Attachments
 * block (what was sent, what was not and why); the `attachments` key they come
 * from is then not printed a second time as a field.
 */
export function describeApproval(
  record: BridgeApprovalRecord,
  attachments: readonly AttachmentLine[] = [],
  files?: FileNames,
  onLoss?: () => void,
): string {
  let lost = false
  const markLoss = () => { lost = true }
  const tail = cardTailHtml(record)
  const block = attachmentsBlock(attachments) ?? (files ? filesBlock(files) : undefined)
  const preview = withAttachmentDetails(withoutPresentation(record.preview), attachments.length ? attachments.map(a => a.name) : files?.names ?? [])
  const complete = (isRecord(preview) ? readConvention(preview, true, markLoss) : undefined) ?? readablePreview(preview, markLoss)
  if (attachmentOrHeadLoss(record, attachments, files)) markLoss()
  // Evaluate the complete message, including the footer, before applying
  // the smaller limits of the page card.
  if (!lost) {
    if ("blocks" in complete) {
      let cut = false
      const full = plainPreviewHtml(record, complete, block, tail, MAX_BODY_CHARS, () => { cut = true })
      if (!cut && visibleLength(full) <= MAX_BODY_CHARS) return full
    }
    const full = `${fullPreviewHtml(record, complete, block)}\n${tail}`
    if (visibleLength(full) <= MAX_BODY_CHARS) return full
  }

  onLoss?.()
  let announced = false
  const markCut = () => { announced = true }
  const conv = isRecord(preview) ? readConvention(preview) : undefined
  const render = (budget: number): string => {
    if (conv) return conventionHtml(record, conv, block, tail, budget, markCut)
    return compactFreePreviewHtml(record, "blocks" in complete ? complete : { blocks: [] }, block, tail, budget, markCut)
  }

  const withNotice = (html: string): string => !announced
    ? `${html.slice(0, -tail.length)}\n<i>Part of this request is missing. Review it on the approval page ("Voir").</i>${tail}`
    : html
  const limit = MAX_COMPACT_CHARS
  let budget = limit
  let html = withNotice(render(budget))
  for (let i = 0; i < 4; i++) {
    const over = visibleLength(html) - limit
    if (over <= 0) return html
    budget -= over + NOTICE_RESERVE
    html = withNotice(render(budget))
  }
  if (visibleLength(html) <= limit) return html
  const plain = htmlToPlain(html)
  const plainTail = htmlToPlain(tail)
  const head = plain.slice(0, plain.length - plainTail.length)
  const cut = cutText(head, limit - plainTail.length - NOTICE_RESERVE - 2)
  return `${escapeHtml(cut.text)}\n${notice(cut)}\n${tail}`
}

// --- The full-text fallback (no approval page configured) ---
//
// A card that announces the approval page must link it, so with no
// `approvals.uiBaseUrl` the bridge does not send that card at all: the whole
// request travels as successive messages instead, closed by a decision card.
// Everything below renders that fallback; nothing here points at a page.

/** The lines of `html`, with a fenced block kept whole: a `<pre>` run is one
 *  line, so no split lands inside it. */
function fencedLines(html: string): string[] {
  const out: string[] = []
  let pre: string[] | undefined
  for (const line of html.split("\n")) {
    if (pre) {
      pre.push(line)
      if (line.includes("</pre>")) {
        out.push(pre.join("\n"))
        pre = undefined
      }
    } else if (line.includes("<pre>") && !line.includes("</pre>")) {
      pre = [line]
    } else {
      out.push(line)
    }
  }
  if (pre && pre.length > 0) out.push(pre.join("\n"))
  return out
}

/** The last index at most `from` where `html` can be cut in two without
 *  breaking a tag or leaving one open: a line break inserted there leaves
 *  every tag closed. Undefined when no such boundary exists (one unbroken
 *  tag run, for example a giant link). */
function safeCut(html: string, from: number): number | undefined {
  let inside = false
  let open = 0
  let cut: number | undefined
  for (let i = 0; i <= from; i++) {
    const ch = html[i]!
    if (inside) {
      if (ch === ">") inside = false
      continue
    }
    if (ch === "<") {
      inside = true
      open += html[i + 1] === "/" ? -1 : 1
      continue
    }
    if (open === 0 && (ch === " " || ch === "\n")) cut = i
  }
  return cut
}

/** One over-long plain text (no tags) as pieces of at most `limit`
 *  characters, cut on line or word boundaries. `cutText` strips trailing
 *  whitespace, so a run of whitespace longer than the limit would return an
 *  empty piece and never advance: such a piece is consumed as a fixed
 *  slice instead, so the loop always makes progress. */
function cutPlain(text: string, limit: number): string[] {
  const cap = Math.max(1, limit)
  const pieces: string[] = []
  let rest = text
  while (rest.length > cap) {
    const cut = cutText(rest, cap)
    if (cut.text.length === 0) {
      pieces.push(rest.slice(0, cap))
      rest = rest.slice(cap)
      continue
    }
    pieces.push(cut.text)
    rest = rest.slice(cut.text.length)
  }
  if (rest.length > 0) pieces.push(rest)
  return pieces
}

/** One over-long line of inline HTML as pieces of at most `limit` visible
 *  characters, cut at word boundaries that leave every tag closed; a line
 *  with no such boundary is cut as plain text, losing only its formatting. */
function cutInline(line: string, limit: number): string[] {
  const pieces: string[] = []
  let rest = line
  while (visibleLength(rest) > limit) {
    const at = safeCut(rest, limit)
    if (at === undefined) return [...pieces, ...cutPlain(htmlToPlain(rest), limit).map(escapeHtml)]
    pieces.push(rest.slice(0, at))
    rest = rest.slice(at + 1)
  }
  return [...pieces, rest]
}

/** One line over the message limit as pieces that each fit: a fenced block
 *  becomes one `<pre>` per fenced line, so the tag is never broken. */
function splitLongLine(line: string, limit: number): string[] {
  if (visibleLength(line) <= limit) return [line]
  if (line.startsWith("<pre>") && line.endsWith("</pre>")) {
    const inner = htmlToPlain(line)
    return inner.split("\n").flatMap(part =>
      visibleLength(part) > limit
        ? cutPlain(part, limit).map(piece => `<pre>${escapeHtml(piece)}</pre>`)
        : [`<pre>${escapeHtml(part)}</pre>`],
    )
  }
  return cutInline(line, limit)
}

/** `html` as Telegram messages whose parsed text is at most `limit`
 *  characters, split on line boundaries so no tag is ever broken. */
export function splitCardMessages(html: string, limit = MAX_BODY_CHARS): string[] {
  const messages: string[] = []
  let current: string[] = []
  let length = 0
  const flush = () => {
    const message = current.join("\n").replace(/^[ \t]*\n+/, "")
    current = []
    length = 0
    if (message.length > 0) messages.push(message)
  }
  for (const line of fencedLines(html)) {
    for (const piece of splitLongLine(line, limit)) {
      const len = visibleLength(piece)
      if (length > 0 && length + 1 + len > limit) flush()
      current.push(piece)
      length += (length > 0 ? 1 : 0) + len
    }
  }
  flush()
  return messages
}

/** A free-form preview as Telegram HTML for the full-text fallback: every block in full. */
function readableFullHtml(readable: ReadablePreview): string {
  const parts: string[] = []
  if (readable.summary !== undefined) parts.push(textToHtml(readable.summary))
  for (const block of readable.blocks) {
    const lines: string[] = []
    if (block.title !== undefined && block.title !== "") {
      lines.push(`<b>${escapeHtml(labelText(block.title))}</b>`)
    }
    for (const field of block.fields) {
      const label =
        field.label !== undefined ? `<b>${escapeHtml(labelText(field.label))}</b>` : undefined
      if (label === undefined) lines.push(escapeHtml(field.value))
      else if (field.multiline) lines.push(`${label}:\n${escapeHtml(field.value)}`)
      else lines.push(`${label}: ${escapeHtml(field.value)}`)
    }
    if (lines.length > 0) parts.push(lines.join("\n"))
  }
  return parts.join("\n\n")
}

function attachmentOrHeadLoss(
  record: BridgeApprovalRecord,
  attachments: readonly AttachmentLine[],
  files: FileNames | undefined,
): boolean {
  return labelText(record.title).length > MAX_CARD_TITLE_CHARS || labelText(record.kind).length > MAX_KIND_CHARS ||
    attachments.some(attachment => !attachment.sent) ||
    files?.names.some(name => labelText(name).length > MAX_LABEL_CHARS) === true || (files?.more ?? 0) > 0
}

/** The whole request as Telegram HTML for a setup with no approval page.
 *  Signal any remaining loss to the caller, which adds the footer. */
export function describeApprovalFull(
  record: BridgeApprovalRecord,
  attachments: readonly AttachmentLine[] = [],
  files?: FileNames,
  onLoss: () => void = () => {},
): string {
  const block = attachmentsBlock(attachments) ?? (files ? filesBlock(files, "chat") : undefined)
  const preview = withAttachmentDetails(withoutPresentation(record.preview), attachments.length ? attachments.map(a => a.name) : files?.names ?? [])
  if (attachmentOrHeadLoss(record, attachments, files)) onLoss()
  const complete = (isRecord(preview) ? readConvention(preview, true, onLoss) : undefined) ?? readablePreview(preview, onLoss)
  return fullPreviewHtml(record, complete, block)
}

function fullPreviewHtml(
  record: BridgeApprovalRecord,
  preview: ConventionPreview | ReadablePreview,
  block?: string,
): string {
  const blocks: string[] = [headHtml(record)]
  if ("sections" in preview) {
    const conv = preview
    if (conv.summary !== undefined) blocks.push(textToHtml(conv.summary))
    for (const section of conv.sections) {
      blocks.push([
        `<b>${escapeHtml(section.title)}</b>`,
        ...section.parts.map(part => part.plain ? escapeHtml(part.text) : textToHtml(part.text)),
      ].filter(Boolean).join("\n"))
    }
    if (conv.links.length > 0) blocks.push(conv.links.join("\n"))
    blocks.push(...conv.rest.map(escapeHtml))
  } else {
    const readable = readableFullHtml(preview)
    if (readable !== "") blocks.push(readable)
  }
  if (block) blocks.push(block)
  return blocks.join("\n\n")
}

/** The closing card of a capped fallback: the title, what was left out,
 *  the files, and the footer. */
function fallbackDecisionCard(
  record: BridgeApprovalRecord,
  attachments: readonly AttachmentLine[],
  files: FileNames | undefined,
  hidden: number,
): string {
  const blocks = [
    headHtml(record),
    `<i>[${hidden} more characters not shown: no approval page is configured (approvals.uiBaseUrl).]</i>`,
  ]
  const block = attachmentsBlock(attachments) ?? (files ? filesBlock(files, "chat") : undefined)
  if (block) blocks.push(block)
  return `${blocks.join("\n\n")}\n${cardTailHtml(record)}`
}

/** The full-text fallback as the messages to send in order: the whole
 *  request in successive messages, the last one closing with the footer.
 *  The caller can offer a decision when the render is complete and every
 *  piece reached the chat. */
export function describeApprovalMessages(
  record: BridgeApprovalRecord,
  attachments: readonly AttachmentLine[] = [],
  files?: FileNames,
  maxMessages = MAX_FALLBACK_MESSAGES,
): { messages: string[]; hidden: number; incomplete?: true } {
  let lost = false
  const full = `${describeApprovalFull(record, attachments, files, () => { lost = true })}\n${cardTailHtml(record)}`
  const chunks = splitCardMessages(full)
  if (chunks.length <= maxMessages) return { messages: chunks, hidden: 0, ...(lost ? { incomplete: true } : {}) }
  const hidden = chunks.slice(maxMessages - 1).reduce((sum, chunk) => sum + visibleLength(chunk), 0)
  return {
    messages: [...chunks.slice(0, maxMessages - 1), fallbackDecisionCard(record, attachments, files, hidden)],
    hidden,
    incomplete: true,
  }
}
