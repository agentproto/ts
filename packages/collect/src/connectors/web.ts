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
import { authorSlug, decodeHtml, extractArticle } from "./extract"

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
      const subjects = [...(a?.subjects ?? [])]
      for (const s of b?.subjects ?? []) if (!subjects.some((x) => x.label === s.label && x.provenance === s.provenance)) subjects.push(s)
      if (!subjects.length) return
      tasks.set(task.id, { ...known, params: { ...known.params, context: { ...(b ?? {}), ...(a ?? {}), subjects } } })
    }
    for (const source of sources) {
      const base: WebTaskContext = source.instance ? { sourceInstance: source.instance } : {}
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
    if (transport.name === "browser") {
      const page = await transport.browser.open(url)
      try {
        const html = await transport.browser.evaluate<string>(page, "document.documentElement.outerHTML")
        const bytes = new TextEncoder().encode(String(html ?? ""))
        const raw: FetchedRaw = { url: page.url ?? url, ext: "html", bytes, httpStatus: 200 }
        failIfEmpty(raw, bytes)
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
    const raw: FetchedRaw = { url: res.url, ext: extOf(contentType), bytes: res.body, httpStatus: res.status }
    if (res.status >= 200 && res.status < 300 && raw.ext === "html" && res.body.byteLength > 0) failIfEmpty(raw, res.body, contentType)
    return { raws: [raw] }
  },

  parse(input) {
    const { raw, task } = input
    // Only a stored HTML page gives an item; anything else keeps its raw and nothing more.
    if (raw.ext !== "html") return {}
    if (raw.httpStatus !== undefined && (BLOCKED_STATUSES.has(raw.httpStatus) || raw.httpStatus < 200 || raw.httpStatus >= 300)) return {}
    const page = extractArticle(decodeHtml(raw.bytes), raw.url)
    if (page.extraction !== "ok") return {}
    return buildItem(page, raw.url, task.params.context as WebTaskContext | undefined)
  },
})

function invalidTask(text: string): CollectTask {
  return { id: `invalid:${text}`, kind: "read", params: { url: text } }
}

/** An HTML page with no extractable article is an `empty` failure: its raw is kept and the engine tries the next transport. */
function failIfEmpty(raw: FetchedRaw, bytes: Uint8Array, contentType?: string): void {
  const page = extractArticle(decodeHtml(bytes, contentType), raw.url)
  if (page.extraction === "ok") return
  throw new TransportError("empty", "no article text in the page", { status: raw.httpStatus, url: raw.url, body: bytes, ext: raw.ext })
}

type Page = ReturnType<typeof extractArticle>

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
