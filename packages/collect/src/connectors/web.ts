/**
 * The `web` connector: an article read by its URL.
 *
 * Planning: one task per URL. The URLs of a source come from
 * `options.urls` (an array of strings) and from its queries when a query
 * text is itself an http(s) URL; a query's subject labels the item. Other
 * connectors queue `web` tasks for the articles they link to with `webTask`.
 */
import { z } from "zod"
import { type CollectTask, type FetchedRaw, defineConnector } from "../connector"
import { canonicalUrl, itemIdFromUrl, textFingerprint } from "../ids"
import type { Actor, Subject } from "../schemas"
import { TransportError } from "../transport"
import { DEFAULT_MAX_INPUT_BYTES, type ArticleExtraction, authorSlug, decodeHtml, extractArticle } from "./extract"

export const WEB_CONNECTOR_ID = "web"

/** What a task carries about where the URL came from. */
export interface WebTaskContext {
  /** Sub-source label copied onto the item. */
  sourceInstance?: string
  /** Subjects copied onto the item. */
  subjects?: Subject[]
  /** The query text or the link that led here. */
  query?: string
  /** Id of the item that links to this page (kept as provenance only). */
  from?: string
  /** Hosts, besides the page's own, a `rel=canonical` may point to. */
  canonicalAliases?: string[]
  /** Most bytes of HTML read from the page (default 5 MiB). */
  maxInputBytes?: number
  /** Most characters of text kept (default 200 000). */
  maxChars?: number
}

/** A `web` task for a URL. Its id is the canonical URL, so the same page is queued once. */
export function webTask(url: string, context: WebTaskContext = {}): CollectTask {
  return {
    id: canonicalUrl(url),
    kind: "read",
    params: { url: url.trim(), ...(Object.keys(context).length ? { context } : {}) },
  }
}

export const WebExt = z.object({
  site: z.string(),
  /** Author name as found on the page. */
  extractedAuthor: z.string().optional(),
  extraction: z.enum(["ok", "empty", "not_html", "blocked"]),
  /** The page says its full text is behind a paywall. */
  paywalled: z.boolean().optional(),
  /** Why the result is partial, comma separated: `input_truncated`, `node_cap`, `text_cap`, `link_cap`. */
  note: z.string().optional(),
})
export type WebExt = z.infer<typeof WebExt>

const isHttpUrl = (s: string): boolean => /^https?:\/\/\S+$/i.test(s.trim()) && URL.canParse(s.trim())

const HTML_TYPE = /^(?:text\/html|application\/xhtml\+xml)\b/i

function headerOf(headers: Record<string, string>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v
  return undefined
}

const extOf = (contentType: string | undefined): string =>
  !contentType || HTML_TYPE.test(contentType) ? "html" : /^application\/pdf\b/i.test(contentType) ? "pdf" : "bin"

const BLOCKED_STATUSES = new Set([401, 403, 429])

export const web = defineConnector({
  id: WEB_CONNECTOR_ID,
  version: "1",
  transports: ["http", "browser"],
  access: { level: "none" },
  capabilities: ["read-by-url"],
  counters: [],
  pace: { delayMs: 1000 },
  ext: WebExt,

  plan(_recipe, sources) {
    const tasks = new Map<string, CollectTask>()
    // The same page asked twice is one task; its subjects are merged so none is lost.
    const add = (task: CollectTask) => {
      const known = tasks.get(task.id)
      if (!known) return void tasks.set(task.id, task)
      const a = known.params?.context as WebTaskContext | undefined
      const b = task.params?.context as WebTaskContext | undefined
      const aliases = [...new Set([...(a?.canonicalAliases ?? []), ...(b?.canonicalAliases ?? [])])]
      const subjects = [...(a?.subjects ?? [])]
      for (const s of b?.subjects ?? []) if (!subjects.some((x) => x.label === s.label && x.provenance === s.provenance)) subjects.push(s)
      if (!subjects.length && !aliases.length) return
      tasks.set(task.id, {
        ...known,
        params: { ...known.params, context: { ...(b ?? {}), ...(a ?? {}), ...(subjects.length ? { subjects } : {}), ...(aliases.length ? { canonicalAliases: aliases } : {}) } },
      })
    }
    for (const source of sources) {
      const base: WebTaskContext = { ...(source.instance ? { sourceInstance: source.instance } : {}), ...limitsOf(source.options) }
      const urls = source.options?.urls
      for (const u of Array.isArray(urls) ? urls : []) {
        if (typeof u !== "string" || !u.trim()) continue
        add(isHttpUrl(u) ? webTask(u, base) : invalidTask(u))
      }
      for (const q of source.queries) {
        const text = q.text.trim()
        add(isHttpUrl(text) ? webTask(text, { ...base, query: text, subjects: [{ label: q.subject, provenance: "query" }] }) : invalidTask(text))
      }
    }
    return [...tasks.values()]
  },

  async fetch(task, transport) {
    const url = String(task.params.url ?? "")
    if (!isHttpUrl(url)) throw new Error(`not an http(s) URL: ${url}`)
    const context = task.params.context as WebTaskContext | undefined
    if (transport.name === "browser") {
      const page = await transport.browser.open(url)
      try {
        // Read outerHTML in bounded chunks and reassemble: a single `evaluate`
        // result is capped by the host, so a large article that only the browser
        // can fetch must not be reported as `empty` just because it was truncated.
        // Cap total bytes to maxInputBytes to bound memory/work on huge pages.
        const capBytes = context?.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES
        let html = ""
        let bytes = 0
        for (let start = 0; ; ) {
          // Never read a full chunk past the cap: ask only for the remaining
          // byte budget in chars (each char is >= 1 UTF-8 byte, so this can
          // only under-read, never overshoot by a whole chunk).
          const want = Math.min(BROWSER_CHUNK_CHARS, Math.max(1, capBytes - bytes))
          const part = await transport.browser.evaluate<string>(page, `document.documentElement.outerHTML.slice(${start},${start + want})`)
          if (!part) break
          html += part
          start += part.length
          bytes += Buffer.byteLength(part, "utf8")
          if (part.length < want || bytes >= capBytes) break
        }
        if (bytes > capBytes) {
          // Trim to the byte cap on a code-point boundary: if the byte at the
          // cut is a UTF-8 continuation byte, the character starting before it
          // is incomplete — walk back to its lead byte and drop it too.
          const buf = Buffer.from(html, "utf8")
          let end = capBytes
          if (end < buf.length && (buf[end]! & 0xc0) === 0x80) {
            while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end--
            end-- // lead byte of the split character
          }
          html = buf.subarray(0, end).toString("utf8")
        }
        // A snapshot is stored as UTF-8, whatever the page declared.
        const raw: FetchedRaw = { url: page.url ?? url, ext: "html", bytes: Buffer.from(html, "utf8"), httpStatus: 200, contentType: SNAPSHOT_TYPE }
        assess(raw, context)
        return { raws: [raw] }
      } finally {
        await transport.browser.close(page)
      }
    }
    const res = await transport.http.request({
      url,
      headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
    })
    const contentType = headerOf(res.headers, "content-type")
    const raw: FetchedRaw = { url: res.url, ext: extOf(contentType), bytes: res.body, httpStatus: res.status, ...(contentType ? { contentType } : {}) }
    if (res.status >= 200 && res.status < 300 && raw.ext === "html" && res.body.byteLength > 0) assess(raw, context)
    return { raws: [raw] }
  },

  parse(input) {
    const { raw, task } = input
    // Only a stored HTML page gives an item; anything else keeps its raw and nothing more.
    if (raw.ext !== "html") return {}
    if (raw.httpStatus !== undefined && (BLOCKED_STATUSES.has(raw.httpStatus) || raw.httpStatus < 200 || raw.httpStatus >= 300)) return {}
    const context = task.params?.context as WebTaskContext | undefined
    const page = readPage(raw.bytes, raw.contentType, raw.url, context)
    if (page.extraction !== "ok") return {}
    // `url` is the one that was asked for; the final one only resolves links and the canonical URL.
    return buildItem(page, String(task.params?.url ?? raw.url), context)
  },
})

const SNAPSHOT_TYPE = "text/html; charset=utf-8"
/** Most characters of `outerHTML` to ask the browser for in a single `evaluate`. A single result is capped by the host (observed 50-100k characters), so a large page is reassembled from bounded chunks. */
const BROWSER_CHUNK_CHARS = 40_000

function limitsOf(options: Record<string, unknown> | undefined): WebTaskContext {
  const out: WebTaskContext = {}
  const aliases = options?.canonicalAliases
  if (Array.isArray(aliases)) {
    const hosts = aliases.filter((h): h is string => typeof h === "string" && h.trim() !== "").map((h) => h.trim().toLowerCase())
    if (hosts.length) out.canonicalAliases = hosts
  }
  for (const key of ["maxInputBytes", "maxChars"] as const) {
    const v = options?.[key]
    if (typeof v === "number" && Number.isInteger(v) && v > 0) out[key] = v
  }
  return out
}

/** The extraction `fetch` just made, so `parse` of the same bytes in the same run does not repeat the work. A pure memo: a miss gives the same result. */
const recent = new WeakMap<Uint8Array, { key: string; page: ArticleExtraction }>()

/** Decode (with the recorded charset, within the input cap) and extract. */
function readPage(bytes: Uint8Array, contentType: string | undefined, url: string, context: WebTaskContext | undefined): ArticleExtraction {
  const key = JSON.stringify([contentType ?? "", url, context ?? null])
  const hit = recent.get(bytes)
  if (hit?.key === key) return hit.page
  const page = extract(bytes, contentType, url, context)
  recent.set(bytes, { key, page })
  return page
}

function extract(bytes: Uint8Array, contentType: string | undefined, url: string, context: WebTaskContext | undefined): ArticleExtraction {
  const cap = context?.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES
  const inputTruncated = bytes.byteLength > cap
  const html = decodeHtml(inputTruncated ? bytes.subarray(0, cap) : bytes, contentType)
  return extractArticle(html, url, {
    inputTruncated,
    ...(context?.maxChars ? { maxChars: context.maxChars } : {}),
    ...(context?.canonicalAliases ? { canonicalAliases: context.canonicalAliases } : {}),
  })
}

function invalidTask(text: string): CollectTask {
  return { id: `invalid:${text}`, kind: "read", params: { url: text } }
}

/** A verification page is a `challenge`, a page with no article text is `empty`: the raw is kept and the engine moves on. */
function assess(raw: FetchedRaw, context: WebTaskContext | undefined): void {
  const page = readPage(raw.bytes, raw.contentType, raw.url, context)
  if (page.extraction === "ok") return
  const cause = page.extraction === "blocked" ? "challenge" : "empty"
  throw new TransportError(cause, cause === "challenge" ? "verification page" : `no article text in the page${page.notes.length ? ` (${page.notes.join(", ")})` : ""}`, { status: raw.httpStatus, url: raw.url, body: raw.bytes, ext: raw.ext, contentType: raw.contentType })
}

type Page = ArticleExtraction

async function buildItem(page: Page, finalUrl: string, context: WebTaskContext | undefined) {
  const domain = new URL(page.canonicalUrl).hostname.replace(/^www\./, "")
  const slug = page.author ? authorSlug(page.author) : ""
  const authorRef = slug ? `web:${domain}/${slug}` : undefined
  const contentId = await textFingerprint(page.text)
  const ext: WebExt = {
    site: page.site,
    ...(page.author ? { extractedAuthor: page.author } : {}),
    extraction: "ok",
    ...(page.paywalled ? { paywalled: true } : {}),
    ...(page.notes.length ? { note: page.notes.join(",") } : {}),
  }
  const actors: Array<z.input<typeof Actor>> = authorRef
    ? [{ ref: authorRef, displayName: page.author, ...(page.authorUrl ? { profileUrl: page.authorUrl } : {}), audience: [] }]
    : []
  return {
    items: [
      {
        id: await itemIdFromUrl(WEB_CONNECTOR_ID, page.canonicalUrl),
        source: WEB_CONNECTOR_ID,
        ...(context?.sourceInstance ? { sourceInstance: context.sourceInstance } : {}),
        kind: "article" as const,
        url: finalUrl,
        canonicalUrl: page.canonicalUrl,
        ...(contentId ? { contentId } : {}),
        subjects: context?.subjects ?? [],
        ...(page.title ? { title: page.title } : {}),
        text: page.text,
        textTruncated: page.textTruncated,
        ...(page.language ? { language: page.language } : {}),
        wordCount: page.wordCount,
        format: page.wordCount >= 400 ? "long article" : "short article",
        ...(authorRef ? { authorRef } : {}),
        ...(page.publishedAt ? { publishedAt: page.publishedAt } : {}),
        outboundLinks: page.outboundLinks,
        hasMedia: page.hasMedia,
        ...(context?.query ? { query: context.query } : {}),
        ext,
      },
    ],
    actors,
  }
}
