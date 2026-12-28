/**
 * What the reader sees of a preview, and what is left out.
 *
 * The preview is parsed by `@agentproto/reach/preview` (the one parser every
 * channel uses). This file only bounds it for display and keeps count of what
 * the screen does not show: a section, a cut text, a link that was refused or
 * not listed, a file, a key the convention does not name. When anything is left
 * out, a compact card must not offer "Approve": the person has not read it all.
 */

import { readablePreview, reachContentFromPreview, type ReadablePreview } from "@agentproto/reach/preview"

import { cleanBlock, cleanLine, safeHttpsUrl } from "./text.js"

export interface ShownSection {
  title: string
  text: string
  titleCut: boolean
  textCut: boolean
}
export interface ShownLink {
  label: string
  host: string
  href: string
}

export interface LeftOut {
  /** Sections not listed or refused by the parser. */
  sections: number
  /** Texts cut to fit (summary, section titles and texts). */
  cuts: number
  /** Links refused by the parser or by the https rule, or not listed. */
  links: number
  /** Files not listed or refused by the parser. */
  files: number
  /** Keys of the preview the convention does not read (counted on the full page only). */
  other: number
  /** Content in the wrong shape (a string where a list belongs, a preview that is not an object): dropped, so counted. */
  malformed: number
}

export interface PreviewModel {
  /** The summary, unless it is the title said again. */
  summary?: { text: string; cut: boolean }
  sections: ShownSection[]
  links: ShownLink[]
  files: string[]
  leftOut: LeftOut
  /** True when nothing is left out. */
  complete: boolean
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
/** A section whose `text` the parser drops for its `body` while the two differ. Identical or empty `text` drops nothing. */
const droppedText = (item: unknown): boolean =>
  isRecord(item) &&
  typeof item.title === "string" &&
  typeof item.body === "string" &&
  typeof item.text === "string" &&
  item.text.trim() !== "" &&
  item.text.trim() !== item.body.trim()

const KNOWN_KEYS = ["summary", "sections", "links", "attachments"]

export interface Bounds {
  summary: number
  sections: number
  sectionTitle: number
  sectionText: number
  links: number
  files: number
  /** Whether links and file names are listed at all. */
  listExtras: boolean
  /**
   * Whether keys of the preview the convention does not read are counted. Only where "everything" is
   * the page itself: the compact card sends the reader to a page that does not show them either.
   */
  countUnread: boolean
}

/**
 * The compact card: sized so that a card the daemon wrote, at its own caps (20 sections, about 600
 * characters each, titles of at most 80), fits whole. Links and files are only counted.
 */
export const COMPACT: Bounds = {
  summary: 280,
  sections: 20,
  sectionTitle: 80,
  sectionText: 640,
  links: 0,
  files: 0,
  listExtras: false,
  countUnread: false,
}
/** The full page (and a card with no page to go to): everything within generous bounds. */
export const FULL: Bounds = {
  summary: 1200,
  sections: 100,
  sectionTitle: 120,
  sectionText: 4000,
  links: 20,
  files: 20,
  listExtras: true,
  countUnread: true,
}

export function describePreview(preview: unknown, title: string, bounds: Bounds): PreviewModel {
  const raw = isRecord(preview) ? preview : {}
  const absent = (v: unknown): boolean => v === undefined || v === null
  const CONVENTION_KEYS = ["summary", "sections", "links", "attachments"] as const
  const carriesConvention = isRecord(preview) && CONVENTION_KEYS.some(key => key in preview)
  const leftOut: LeftOut = { sections: 0, cuts: 0, links: 0, files: 0, other: 0, malformed: 0 }
  const rawCount = (key: string): number => (Array.isArray(raw[key]) ? (raw[key] as unknown[]).length : 0)

  const convention = carriesConvention ? reachContentFromPreview(preview, title) : undefined
  const readable: ReadablePreview | undefined = carriesConvention ? undefined : readablePreview(preview)
  const rawSummary = convention ? convention.summary : readable?.summary
  // The summary: not repeated when it is the title said again.
  const summaryLine = rawSummary !== undefined ? cleanLine(rawSummary, bounds.summary) : undefined
  const titleLine = cleanLine(title, 10_000).text
  const summary =
    summaryLine === undefined || summaryLine.text === "" || cleanLine(rawSummary!, 10_000).text === titleLine
      ? undefined
      : { text: summaryLine.text, cut: summaryLine.cut }
  if (summary?.cut) leftOut.cuts += 1

  const sections: ShownSection[] = []
  const parsedSections: Array<{ title: string; text: string }> = convention
    ? (convention.sections ?? [])
    : (readable?.blocks ?? []).flatMap(block => {
        if (block.title !== undefined && block.title !== "") {
          const text = block.fields
            .map(field =>
              field.label === undefined
                ? field.value
                : field.multiline
                  ? `${field.label}:\n${field.value}`
                  : `${field.label}: ${field.value}`,
            )
            .join("\n")
          return [{ title: block.title, text }]
        }
        return block.fields.map(field => ({ title: field.label ?? "", text: field.value }))
      })
  for (const s of parsedSections.slice(0, bounds.sections)) {
    const t = cleanLine(s.title, bounds.sectionTitle)
    const x = cleanBlock(s.text, bounds.sectionText)
    sections.push({ title: t.text, text: x.text, titleCut: t.cut, textCut: x.cut })
    if (t.cut) leftOut.cuts += 1
    if (x.cut) leftOut.cuts += 1
  }
  leftOut.sections = carriesConvention
    ? rawCount("sections") - sections.length
    : parsedSections.length - sections.length

  const links: ShownLink[] = []
  const parsedLinks = convention?.links ?? []
  const usable = parsedLinks.flatMap(l => {
    const url = safeHttpsUrl(l.url)
    return url ? [{ label: l.label, url }] : []
  })
  for (const l of usable.slice(0, bounds.listExtras ? bounds.links : 0)) {
    links.push({ label: cleanLine(l.label, bounds.sectionTitle).text, host: l.url.hostname, href: l.url.href })
  }
  // Refused by the parser or by the https rule, or simply not listed.
  leftOut.links = rawCount("links") - links.length

  let files: string[] = []
  if (convention) {
    const parsedFiles = (convention.attachments ?? []).map(a => a.name)
    files = bounds.listExtras ? parsedFiles.slice(0, bounds.files).map(n => cleanLine(n, 120).text) : []
    leftOut.files = rawCount("attachments") - files.length

    leftOut.other = !bounds.countUnread ? 0 : Object.keys(raw).filter(k => !KNOWN_KEYS.includes(k)).length

    // Content the parser drops without a word: a known key of the wrong shape, or a preview that is not
    // an object and says something. An absent preview, an empty text and an empty list say nothing.
    const isList = Array.isArray
    const says = (v: unknown): boolean =>
      typeof v === "string" ? v.trim() !== "" : Array.isArray(v) ? v.length > 0 : !absent(v) && v !== false
    const malformed = (key: string, ok: (v: unknown) => boolean): number => (absent(raw[key]) || ok(raw[key]) ? 0 : 1)
    leftOut.malformed =
      (isRecord(preview) || !says(preview) ? 0 : 1) +
      malformed("summary", v => typeof v === "string") +
      malformed("sections", isList) +
      malformed("links", isList) +
      malformed("attachments", isList) +
      // A section with both `body` and a different `text`: the parser keeps `body` and drops `text`.
      (Array.isArray(raw.sections) ? raw.sections.filter(droppedText).length : 0)
  } else {
    // A free-form preview has no links or files of its own; every key it carries is shown as text.
    leftOut.other = 0
    leftOut.malformed = 0
  }

  const complete = Object.values(leftOut).every(n => n === 0)
  return {
    ...(summary ? { summary } : {}),
    sections,
    links,
    files,
    leftOut,
    complete,
  }
}
