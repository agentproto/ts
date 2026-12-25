import type { MemoryDocument } from "./types.js"

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function summaryOf(item: MemoryDocument): string {
  const description = item.description ? oneLine(item.description) : ""
  if (description) return description
  return oneLine(item.body.trim().split(/\n\s*\n/)[0] ?? "")
}

/**
 * One item as a digest or moment block entry (AIP-72 section 9): type, id,
 * slug, title, polarity on feedback, then the description or else the body's
 * first paragraph, on a second line.
 */
export function renderMemoryEntry(item: MemoryDocument): string {
  const type = item.type ?? item.kind ?? ""
  const fields = [`type: ${type}`, `id: ${item.id}`]
  if (item.slug) fields.push(`slug: ${item.slug}`)
  fields.push(`title: ${oneLine(item.title ?? item.name ?? "")}`)
  if (type === "feedback" && item.polarity) fields.push(`polarity: ${item.polarity}`)
  const summary = summaryOf(item)
  return `- ${fields.join("; ")}${summary ? `\n  ${summary}` : ""}`
}
