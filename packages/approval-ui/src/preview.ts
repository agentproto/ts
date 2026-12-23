/**
 * The preview of a request, read for display: `preview.summary`,
 * `preview.sections`, `preview.links` and the names in `preview.attachments`.
 *
 * This follows the same convention as `reachContentFromPreview` of
 * `@agentproto/reach` (summary falls back to the title; a section needs a
 * string `title` and a string `body` or `text`, `body` winning; a link needs a
 * label and an absolute https URL; an attachment is a bare file name). It is
 * written here because that package cannot be loaded in a browser: its entry
 * file imports `node:fs/promises` at the top and ships as one bundle with no
 * sub-path for the parser.
 *
 * It only reads for display. It decides nothing, and every string it returns
 * is rendered as text.
 */

import { safeHttpsUrl } from "./text.js"

export interface PreviewSection {
  title: string
  text: string
}
export interface PreviewLink {
  label: string
  url: string
}
export interface PreviewContent {
  summary: string
  sections: PreviewSection[]
  links: PreviewLink[]
  attachments: string[]
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)

function isBareFileName(name: string): boolean {
  const t = name.trim()
  return t !== "" && t !== "." && t !== ".." && !/[/\\]/.test(t) && !t.includes("\0")
}

function attachmentName(item: unknown): string | undefined {
  if (typeof item === "string") return item
  if (!isRecord(item)) return undefined
  for (const key of ["name", "filename", "fileName"]) {
    const v = item[key]
    if (typeof v === "string" && isBareFileName(v)) return v
  }
  return undefined
}

export function readPreview(preview: unknown, fallbackSummary: string): PreviewContent {
  const p = isRecord(preview) ? preview : {}
  const summary = typeof p.summary === "string" && p.summary.trim() !== "" ? p.summary : fallbackSummary

  const sections: PreviewSection[] = []
  if (Array.isArray(p.sections)) {
    for (const item of p.sections) {
      if (!isRecord(item) || typeof item.title !== "string") continue
      const text = typeof item.body === "string" ? item.body : typeof item.text === "string" ? item.text : undefined
      if (text !== undefined) sections.push({ title: item.title, text })
    }
  }

  const links: PreviewLink[] = []
  if (Array.isArray(p.links)) {
    for (const item of p.links) {
      if (isRecord(item) && typeof item.label === "string" && typeof item.url === "string" && safeHttpsUrl(item.url)) {
        links.push({ label: item.label, url: item.url })
      }
    }
  }

  const attachments: string[] = []
  if (Array.isArray(p.attachments)) {
    for (const item of p.attachments) {
      const name = attachmentName(item)
      if (name !== undefined && isBareFileName(name) && !attachments.includes(name)) attachments.push(name)
    }
  }
  return { summary, sections, links, attachments }
}
