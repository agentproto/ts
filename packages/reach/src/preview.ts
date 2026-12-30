/**
 * The one convention parser: an approval `preview` (whatever the requester
 * wrote) turned into REACH content.
 *
 * - `summary` is `preview.summary` when it is a non-empty string, else the
 *   record title the host passes in.
 * - `sections` keeps the entries with a string `title` and `text`.
 * - `links` keeps the entries with a string `label` and an `https:` url.
 * - `attachments` keeps bare file names (a string, or an object with `name`, `filename` or `fileName`): a name with
 *   a path separator, `.` or `..` is dropped.
 * - Every other key (the legacy preview shapes) is dropped: it stays on the
 *   record for the approval page.
 */

import type { ReachAttachment, ReachContent, ReachLink, ReachSection } from "./types.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === "https:"
  } catch {
    return false
  }
}

/** A bare file name: no separator, not `.` or `..`, not empty. */
export function isBareFileName(name: string): boolean {
  const trimmed = name.trim()
  return trimmed !== "" && trimmed !== "." && trimmed !== ".." && !/[/\\]/.test(trimmed) && !trimmed.includes("\0")
}

/**
 * The one rule for an attachment item's name: a string is its own name; an
 * object's name is the first usable string among `name`, `filename`,
 * `fileName` (a non-empty bare file name: an unusable earlier key does not
 * shadow a later one). Anything else has no name. A string item is returned as is: the
 * caller applies its own rule to it.
 */
export function attachmentNameOf(item: unknown): string | undefined {
  if (typeof item === "string") return item
  if (!isRecord(item)) return undefined
  for (const key of ["name", "filename", "fileName"]) {
    const value = item[key]
    if (typeof value === "string" && isBareFileName(value)) return value
  }
  return undefined
}

/** One readable `label: value` line (or paragraph) of a free-form preview. */
export interface ReadablePreviewField {
  /** Absent on a bare text value (a preview that is a string or a list of strings). */
  label?: string
  /** The value as text, with real line breaks and never JSON. */
  value: string
  /** True when the value reads as a paragraph (line breaks or over ~120 chars). */
  multiline: boolean
}

/** One readable block: a list item (with its short first field as title) or a group of fields. */
export interface ReadablePreviewBlock {
  title?: string
  fields: ReadablePreviewField[]
}

/** A free-form preview turned into readable text: an optional summary and ordered blocks. */
export interface ReadablePreview {
  summary?: string
  blocks: ReadablePreviewBlock[]
}

const isRecordValue = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v)
const isScalar = (v: unknown): boolean =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean" || typeof v === "bigint"
const LONG_FIELD_CHARS = 120
const MAX_ITEM_TITLE_CHARS = 80
const SUMMARY_KEYS = new Set(["summary", "resume"])
/** The keys of the `{ summary, sections }` preview convention. */
export const PREVIEW_CONVENTION_KEYS = ["summary", "sections", "links", "attachments"] as const

/** True when an object carries at least one convention key, whatever its shape
 *  (a renderer counts a malformed one instead of reading it as free-form). */
export function hasPreviewConventionKeys(preview: unknown): boolean {
  return isRecordValue(preview) && PREVIEW_CONVENTION_KEYS.some(key => key in preview)
}

/** True when a preview follows the convention: at least one convention key is
 *  present and every convention key it carries has the expected shape. */
export function followsPreviewConvention(preview: unknown): boolean {
  if (preview === undefined) return true
  if (!isRecordValue(preview)) return false
  if (!PREVIEW_CONVENTION_KEYS.some(key => preview[key] !== undefined)) return false
  const { summary, sections, links, attachments } = preview
  if (summary !== undefined && typeof summary !== "string") return false
  if (sections !== undefined) {
    if (!Array.isArray(sections)) return false
    for (const item of sections) {
      if (!isRecordValue(item) || typeof item.title !== "string") return false
      if (typeof item.text !== "string" && typeof item.body !== "string") return false
    }
  }
  if (links !== undefined) {
    if (!Array.isArray(links)) return false
    for (const item of links) {
      if (!isRecordValue(item) || typeof item.label !== "string" || typeof item.url !== "string" || !isHttps(item.url)) return false
    }
  }
  if (attachments !== undefined) {
    if (!Array.isArray(attachments)) return false
    if (
      attachments.length > 0 &&
      !attachments.every(item => {
        const name = attachmentNameOf(item)
        return name !== undefined && isBareFileName(name)
      })
    ) {
      return false
    }
  }
  return true
}

/** Literal `\n` / `\r\n` sequences an agent wrote in a JSON string become real line breaks. */
function decodeEscapedBreaks(text: string): string {
  return text.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\r\n?/g, "\n")
}

function scalarText(value: unknown): string {
  if (typeof value === "string") return decodeEscapedBreaks(value).trim()
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
  return ""
}

/** Any value as readable text: never JSON, lists joined with commas, records as `label: value` lines. */
function valueLines(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (isScalar(value)) return scalarText(value)
  if (Array.isArray(value)) {
    const items = value.filter(item => item !== null && item !== undefined)
    if (items.length === 0) return ""
    if (items.every(isScalar)) return items.map(scalarText).filter(Boolean).join(", ")
    return items
      .map(item => valueLines(item))
      .filter(text => text !== "")
      .join("\n\n")
  }
  if (isRecordValue(value)) {
    const lines: string[] = []
    for (const [key, child] of Object.entries(value)) {
      if (key === "presentation" || child === null || child === undefined) continue
      const text = valueLines(child)
      if (text === "") continue
      lines.push(text.includes("\n") || text.length > LONG_FIELD_CHARS ? `${key}:\n${text}` : `${key}: ${text}`)
    }
    return lines.join("\n")
  }
  return String(value)
}

/** Write controls visibly. Line breaks are layout in values, but never in keys. */
export function visiblePreviewText(text: string, singleLine = false, complete = false): string {
  const controls = complete
    ? /(\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*|[#*0-9]\uFE0F\u20E3)|[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu
    : /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/gu
  return text.replace(controls, (char, emoji, offset: number) => {
    if (complete && (typeof emoji === "string" || char === "\t")) return char
    if (char === "\n" && !singleLine) return char
    // A CRLF pair is one line break; a lone carriage return stays visible.
    if (complete && !singleLine && char === "\r" && text[offset + 1] === "\n") return ""
    const hex = char.codePointAt(0)!.toString(16)
    return char.length === 1 ? `\\u${hex.padStart(4, "0")}` : `\\u{${hex}}`
  })
}

/** Walk the whole value. The loss signal covers values outside the stored JSON
 * format and bounds recursion for previews supplied directly by a caller. */
function completeValue(value: unknown, onLoss: () => void, depth = 0): string {
  if (typeof value === "string") {
    const text = visiblePreviewText(value, false, true)
    return text.trim() === "" && !text.includes("\t") ? JSON.stringify(value) : text
  }
  if (value === null || value === undefined || isScalar(value)) return String(value)
  if (depth < 64) {
    if (Array.isArray(value)) {
      if (value.length === 0) return "(empty list)"
      return Array.from(value, item => `- ${completeValue(item, onLoss, depth + 1).replace(/\n/g, "\n  ")}`).join("\n")
    }
    if (isRecordValue(value) && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
      const entries = Object.entries(value)
      if (entries.length === 0) return "(empty object)"
      return entries.map(([key, child]) => {
        const label = visiblePreviewText(key, true, true) || '""'
        const text = completeValue(child, onLoss, depth + 1)
        return text.includes("\n") ? `${label}:\n  ${text.replace(/\n/g, "\n  ")}` : `${label}: ${text}`
      }).join("\n")
    }
  }
  onLoss()
  return "(value could not be shown)"
}

/** One arbitrary preview value as text and whether it reads as a paragraph.
 * With a loss handler, keep every field and value for a decision surface. */
export function readableValue(value: unknown, onLoss?: () => void): { text: string; multiline: boolean } {
  const text = onLoss ? completeValue(value, onLoss) : valueLines(value)
  return { text, multiline: text.includes("\n") || text.length > LONG_FIELD_CHARS }
}

function itemBlock(record: Record<string, unknown>, onLoss?: () => void): ReadablePreviewBlock | undefined {
  const entries = Object.entries(record).filter(
    ([key, value]) => onLoss || (key !== "presentation" && value !== null && value !== undefined),
  )
  if (entries.length === 0) return undefined
  let titleIndex = -1
  for (let i = 0; i < (onLoss ? 1 : entries.length); i++) {
    const value = entries[i]![1]
    if (typeof value !== "string") continue
    const text = (onLoss ? visiblePreviewText(value, false, true) : decodeEscapedBreaks(value)).trim()
    if (text !== "" && text.length <= MAX_ITEM_TITLE_CHARS && !text.includes("\n")) {
      titleIndex = i
      break
    }
  }
  const titleEntry = entries[titleIndex]
  const title = titleEntry && (onLoss
    ? `${visiblePreviewText(titleEntry[0], true, true) || '""'}: ${completeValue(titleEntry[1], onLoss)}`
    : scalarText(titleEntry[1]))
  const fields: ReadablePreviewField[] = []
  entries.forEach(([label, value], index) => {
    if (index === titleIndex) return
    const readable = readableValue(value, onLoss)
    if (readable.text !== "") fields.push({ label, value: readable.text, multiline: readable.multiline })
  })
  return { ...(title !== undefined ? { title } : {}), fields }
}

/**
 * Read a free-form preview (an object, a list of objects, a string) the way
 * a person reads it: a list of objects becomes one block per item (its first
 * short field as title, the other fields `label: value`, long texts as
 * paragraphs with real line breaks); a plain object becomes `label: value`
 * lines. With a loss handler, titles keep their field name, and no unknown
 * keys, list items or empty values are discarded.
 */
export function readablePreview(preview: unknown, onLoss?: () => void): ReadablePreview {
  const field = (value: unknown, label?: string): ReadablePreviewField => {
    const { text, multiline } = readableValue(value, onLoss)
    return { ...(label === undefined ? {} : { label }), value: text, multiline }
  }
  if (onLoss && preview !== undefined && (!isRecordValue(preview) && !Array.isArray(preview) ||
      Object.keys(preview).length === 0)) {
    return { blocks: [{ fields: [field(preview)] }] }
  }
  if (preview === null || preview === undefined) return { blocks: [] }
  if (typeof preview === "string") {
    const text = decodeEscapedBreaks(preview).trim()
    if (text === "") return { blocks: [] }
    return { blocks: [{ fields: [{ value: text, multiline: text.includes("\n") || text.length > LONG_FIELD_CHARS }] }] }
  }
  if (Array.isArray(preview)) {
    const blocks: ReadablePreviewBlock[] = []
    for (const item of preview) {
      if (!onLoss && (item === null || item === undefined)) continue
      if (isRecordValue(item)) {
        const block = itemBlock(item, onLoss)
        if (block) blocks.push(block)
        else if (onLoss) blocks.push({ fields: [field(item)] })
        continue
      }
      const readable = readableValue(item, onLoss)
      if (readable.text !== "") blocks.push({ fields: [{ value: readable.text, multiline: readable.multiline }] })
    }
    return { blocks }
  }
  if (!isRecordValue(preview)) {
    if (isScalar(preview)) {
      const text = scalarText(preview)
      if (text !== "") return { blocks: [{ fields: [{ value: text, multiline: false }] }] }
    }
    return { blocks: [] }
  }

  const entries = Object.entries(preview).filter(
    ([key, value]) => onLoss || (key !== "presentation" && value !== null && value !== undefined),
  )
  let summary: string | undefined
  let summaryKey: string | undefined
  for (const [key, value] of entries) {
    if (typeof value !== "string" || !SUMMARY_KEYS.has(key.toLowerCase())) continue
    const text = onLoss ? completeValue(value, onLoss) : decodeEscapedBreaks(value).trim()
    if (text === "") continue
    summary = onLoss && key !== "summary" ? `${visiblePreviewText(key, true, true)}: ${text}` : text
    summaryKey = key
    break
  }

  const blocks: ReadablePreviewBlock[] = []
  let current: ReadablePreviewField[] = []
  const flush = (): void => {
    if (current.length > 0) {
      blocks.push({ fields: current })
      current = []
    }
  }
  for (const [key, value] of entries) {
    if (key === summaryKey) continue
    if (onLoss && isRecordValue(value) && Object.keys(value).length > 0) {
      flush()
      blocks.push({
        title: `${visiblePreviewText(key, true, true) || '""'}:`,
        fields: Object.entries(value).map(([label, item]) => field(item, label)),
      })
      continue
    }
    if (onLoss && Array.isArray(value) && value.some(isRecordValue)) {
      flush()
      blocks.push({ title: `${visiblePreviewText(key, true, true) || '""'}:`, fields: [] })
      for (const item of value) {
        blocks.push((isRecordValue(item) && itemBlock(item, onLoss)) || { fields: [field(item)] })
      }
      continue
    }
    if (!onLoss && Array.isArray(value)) {
      const items = value.filter(item => item !== null && item !== undefined)
      if (items.length === 0) continue
      if (!items.some(isRecordValue)) {
        const readable = readableValue(value)
        if (readable.text !== "") current.push({ label: key, value: readable.text, multiline: readable.multiline })
        continue
      }
      flush()
      for (const item of items) {
        if (isRecordValue(item)) {
          const block = itemBlock(item)
          if (block) blocks.push(block)
          continue
        }
        const readable = readableValue(item)
        if (readable.text !== "") blocks.push({ fields: [{ label: key, value: readable.text, multiline: readable.multiline }] })
      }
      continue
    }
    if (!onLoss && isRecordValue(value)) {
      flush()
      const block = itemBlock(value)
      if (block) blocks.push({ ...block, title: block.title ?? key })
      continue
    }
    const readable = readableValue(value, onLoss)
    if (readable.text !== "") current.push({ label: key, value: readable.text, multiline: readable.multiline })
  }
  flush()
  return { ...(summary !== undefined ? { summary } : {}), blocks }
}

export function reachContentFromPreview(preview: unknown, fallbackSummary: string): ReachContent {
  const p = isRecord(preview) ? preview : {}
  const summary = typeof p.summary === "string" && p.summary.trim() !== "" ? p.summary : fallbackSummary

  const sections: ReachSection[] = []
  if (Array.isArray(p.sections)) {
    for (const item of p.sections) {
      if (!isRecord(item) || typeof item.title !== "string") continue
      // `body` is accepted as an alias of `text`; `body` wins when both exist.
      const text = typeof item.body === "string" ? item.body : typeof item.text === "string" ? item.text : undefined
      if (text !== undefined) sections.push({ title: item.title, text })
    }
  }

  const links: ReachLink[] = []
  if (Array.isArray(p.links)) {
    for (const item of p.links) {
      if (isRecord(item) && typeof item.label === "string" && typeof item.url === "string" && isHttps(item.url)) {
        links.push({ label: item.label, url: item.url })
      }
    }
  }

  const attachments: ReachAttachment[] = []
  if (Array.isArray(p.attachments)) {
    for (const item of p.attachments) {
      const name = attachmentNameOf(item)
      if (name !== undefined && isBareFileName(name) && !attachments.some(a => a.name === name)) {
        attachments.push({ name })
      }
    }
  }

  return {
    summary,
    ...(sections.length > 0 ? { sections } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  }
}
