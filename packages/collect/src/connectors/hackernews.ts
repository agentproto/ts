/**
 * The `hackernews` connector: a search of Hacker News, its submissions, the
 * article each submission links to, and the submitter's karma.
 *
 * Planning: one task per query of a source (`queries[].text` is the search
 * text, `queries[].subject` labels the items); `options.limit` (default 5,
 * at most 50) and `options.tags` (default `story`) shape the search.
 *
 * Fetch (http transport, the public search API needs no key): the search
 * answer is stored as it came. Each hit queues two follow-ups of the same
 * connector: the submitter's page (the only writer of the submitter's
 * `Actor` record, whose karma becomes a `karma` audience reading) and,
 * when the submission links to an article, the article itself, queued
 * with `webTask` so the task id is the canonical URL (two submissions of
 * the same page read it once). A submission carries its `authorRef`
 * whatever happens to the follow-ups. The article is read over
 * http, extracted with the same machinery as the `web` connector, and
 * written as a `web` item (same id semantics, `links.target` of the
 * submission points at it): a recipe that also reads the page with the
 * `web` connector deduplicates against it. A blocked or unreadable article
 * fails its own task, visibly, and the run goes on.
 *
 * Read-only: GET requests only.
 */
import { z } from "zod"
import { type CollectTask, type FetchedRaw, type ParseResult, type ParsedItem, type ParsedObservation, defineConnector } from "../connector"
import { type Actor } from "../schemas"
import { type HttpTransport, TransportError } from "../transport"
import { itemIdFromUrl, textFingerprint } from "../ids"
import { DEFAULT_MAX_INPUT_BYTES, type ArticleExtraction, authorSlug, decodeHtml, extractArticle } from "./extract"
import { WebExt, type WebTaskContext, webTask } from "./web"

export const HACKERNEWS_CONNECTOR_ID = "hackernews"

const ALGOLIA = "https://hn.algolia.com/api/v1"

export const HackernewsExt = z.object({
  /** The search text that found this submission. */
  query: z.string(),
  /** The tags the search asked for. */
  tags: z.string(),
  /** The article URL the submission points at, when it has one. */
  articleUrl: z.string().optional(),
  /** An Ask/Show/text submission: no linked article. */
  selfSubmission: z.boolean().optional(),
})
export type HackernewsExt = z.infer<typeof HackernewsExt>

/** One search answer, as the API gives it. */
interface SearchAnswer {
  hits?: Array<Record<string, unknown>>
}

/** One user answer, as the API gives it. */
interface UserAnswer {
  username?: string
  karma?: number
  created_at?: string
}

const slugOf = (text: string, i: number): string =>
  text.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `q${i}`

/** A `hackernews` search task for one query. */
export function hackernewsSearchTask(query: string, limit: number, tags: string, context: WebTaskContext = {}): CollectTask {
  return {
    id: `search:${slugOf(query, 0)}:${tags}`,
    kind: "search",
    params: { query: query.trim(), limit, tags, ...(Object.keys(context).length ? { context } : {}) },
  }
}

export const hackernews = defineConnector({
  id: HACKERNEWS_CONNECTOR_ID,
  version: "1",
  transports: ["http"],
  access: { level: "none" },
  capabilities: ["search", "author-profile"],
  counters: [
    { name: "points", unit: "points", scope: "root", primary: true },
    { name: "comments", unit: "count", scope: "thread" },
  ],
  pace: { delayMs: 1000, maxTasksPerRun: 40 },
  ext: z.union([HackernewsExt, WebExt]),

  plan(_recipe, sources) {
    const tasks = new Map<string, CollectTask>()
    // The same search text asked twice is one task; its subjects are merged and
    // the larger limit wins, so neither source's request is silently dropped.
    const add = (task: CollectTask) => {
      const known = tasks.get(task.id)
      if (!known) return void tasks.set(task.id, task)
      const a = known.params?.context as WebTaskContext | undefined
      const b = task.params?.context as WebTaskContext | undefined
      const subjects = [...(a?.subjects ?? [])]
      for (const s of b?.subjects ?? []) if (!subjects.some((x) => x.label === s.label && x.provenance === s.provenance)) subjects.push(s)
      const limit = Math.max(Number(known.params?.limit ?? 0), Number(task.params?.limit ?? 0))
      tasks.set(task.id, {
        ...known,
        params: { ...known.params, limit, context: { ...(b ?? {}), ...(a ?? {}), subjects } },
      })
    }
    for (const source of sources) {
      const limit = limitOf(source.options?.limit)
      const tags = tagsOf(source.options?.tags)
      const instance = source.instance ? { sourceInstance: source.instance } : {}
      for (const q of source.queries) {
        const text = q.text.trim()
        const context: WebTaskContext = {
          ...instance,
          query: text,
          subjects: [{ label: q.subject, provenance: "query" }],
        }
        const task = text
          ? hackernewsSearchTask(text, limit, tags, context)
          : { id: `invalid:${q.text}`, kind: "search", params: { query: q.text, limit, tags } }
        add(task)
      }
    }
    return [...tasks.values()]
  },

  async fetch(task, transport) {
    if (transport.name !== "http") throw new Error("the hackernews connector fetches over http")
    if (task.kind === "user") {
      const name = String(task.params.name)
      const url = `${ALGOLIA}/users/${encodeURIComponent(name)}`
      const res = await transport.http.request({ url, headers: { accept: "application/json" } })
      if (res.status !== 200) throw new Error(`user ${name}: HTTP ${res.status}`)
      return { raws: [{ url: res.url, ext: "json", bytes: res.body, httpStatus: res.status }] }
    }
    if (task.kind === "read") return readArticle(String(task.params.url), task.params?.context as WebTaskContext | undefined, transport)
    const query = String(task.params.query)
    if (!query.trim()) throw new Error("an empty search text")
    const limit = limitOf(task.params.limit)
    const tags = tagsOf(task.params.tags)
    const url = `${ALGOLIA}/search?query=${encodeURIComponent(query)}&tags=${encodeURIComponent(tags)}&hitsPerPage=${limit}`
    const res = await transport.http.request({ url, headers: { accept: "application/json" } })
    if (res.status !== 200) throw new Error(`search: HTTP ${res.status}`)
    const answer = JSON.parse(new TextDecoder().decode(res.body)) as SearchAnswer
    const context = task.params?.context as WebTaskContext | undefined
    const tasks: CollectTask[] = []
    const authors = new Set<string>()
    for (const hit of answer.hits ?? []) {
      const author = typeof hit.author === "string" && hit.author ? hit.author : undefined
      if (author && !authors.has(author)) {
        authors.add(author)
        tasks.push({ id: `user:${author}`, kind: "user", params: { name: author } })
      }
      const id = typeof hit.objectID === "string" || typeof hit.objectID === "number" ? String(hit.objectID) : undefined
      const article = typeof hit.url === "string" && /^https?:\/\//i.test(hit.url) ? hit.url : undefined
      if (id && article) tasks.push(webTask(article, { from: `${HACKERNEWS_CONNECTOR_ID}:${id}`, ...context }))
    }
    return { raws: [{ url: res.url, ext: "json", bytes: res.body, httpStatus: res.status }], tasks }
  },

  parse({ raw, task }) {
    if (raw.httpStatus !== undefined && (raw.httpStatus < 200 || raw.httpStatus >= 300)) return {}
    if (task.kind === "user") return parseUser(raw.bytes, raw.fetchedAt)
    if (task.kind === "read") return parseArticle(raw, String(task.params.url ?? raw.url), task.params?.context as WebTaskContext | undefined)
    const answer = JSON.parse(new TextDecoder().decode(raw.bytes)) as SearchAnswer
    const context = task.params?.context as WebTaskContext | undefined
    const query = String(task.params.query)
    const tags = tagsOf(task.params.tags)
    const items: ParsedItem[] = []
    const observations: ParsedObservation[] = []
    for (const hit of answer.hits ?? []) {
      const id = typeof hit.objectID === "string" || typeof hit.objectID === "number" ? String(hit.objectID) : undefined
      const title = typeof hit.title === "string" && hit.title ? hit.title : undefined
      if (!id || !title) continue
      const item = `${HACKERNEWS_CONNECTOR_ID}:${id}`
      const author = typeof hit.author === "string" && hit.author ? hit.author : undefined
      const authorRef = author ? `${HACKERNEWS_CONNECTOR_ID}:u:${author}` : undefined
      const article = typeof hit.url === "string" && /^https?:\/\//i.test(hit.url) ? hit.url : undefined
      items.push({
        id: item,
        source: HACKERNEWS_CONNECTOR_ID,
        ...(context?.sourceInstance ? { sourceInstance: context.sourceInstance } : {}),
        kind: "submission",
        url: `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`,
        canonicalUrl: `https://news.ycombinator.com/item?id=${encodeURIComponent(id)}`,
        title,
        ...(article ? { outboundLinks: [article], links: { target: article } } : {}),
        ...(authorRef ? { authorRef, submitterRef: authorRef } : {}),
        ...(typeof hit.created_at === "string" ? { postedAt: hit.created_at } : {}),
        subjects: context?.subjects ?? [],
        ...(context?.query ? { query: context.query } : {}),
        ext: {
          query,
          tags,
          ...(article ? { articleUrl: article } : { selfSubmission: true }),
        },
      })
      observations.push({
        itemId: item,
        metrics: {
          ...(typeof hit.points === "number" ? { points: hit.points } : {}),
          ...(typeof hit.num_comments === "number" ? { comments: hit.num_comments } : {}),
        },
      })
    }
    return { items, observations }
  },
})

/** At most this many hits per search (the API's own cap is 1000). */
function limitOf(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isInteger(n) || n < 1) return 5
  return Math.min(n, 50)
}

/** The search tags, defaulting to stories. */
function tagsOf(value: unknown): string {
  const t = typeof value === "string" ? value.trim() : ""
  return t || "story"
}

/** The actor of one submitter, with the karma reading of the fetched answer. */
function parseUser(bytes: Uint8Array, fetchedAt: string): ParseResult {
  const user = JSON.parse(new TextDecoder().decode(bytes)) as UserAnswer
  if (!user.username) return {}
  const karma = typeof user.karma === "number" ? user.karma : undefined
  const actors: Array<z.input<typeof Actor>> = [{
    ref: `${HACKERNEWS_CONNECTOR_ID}:u:${user.username}`,
    handle: user.username,
    profileUrl: `https://news.ycombinator.com/user?id=${encodeURIComponent(user.username)}`,
    ...(user.created_at ? { accountCreatedAt: user.created_at } : {}),
    audience: karma === undefined
      ? [{ measuredAt: fetchedAt, kind: "karma" as const, unknown: "not_exposed" as const }]
      : [{ measuredAt: fetchedAt, kind: "karma" as const, value: karma, rawValue: String(karma) }],
  }]
  return { actors }
}

const HTML_TYPE = /^(?:text\/html|application\/xhtml\+xml)\b/i

function headerOf(headers: Record<string, string>, name: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name) return v
  return undefined
}

const extOf = (contentType: string | undefined): string =>
  !contentType || HTML_TYPE.test(contentType) ? "html" : /^application\/pdf\b/i.test(contentType) ? "pdf" : "bin"

/** The extraction `fetch` just made, so `parse` of the same bytes does not repeat the work. */
const recent = new WeakMap<Uint8Array, { key: string; page: ArticleExtraction }>()

function readArticleHtml(bytes: Uint8Array, contentType: string | undefined, url: string, context: WebTaskContext | undefined): ArticleExtraction {
  const key = JSON.stringify([contentType ?? "", url, context ?? null])
  const hit = recent.get(bytes)
  if (hit?.key === key) return hit.page
  const inputTruncated = bytes.byteLength > DEFAULT_MAX_INPUT_BYTES
  const html = decodeHtml(inputTruncated ? bytes.subarray(0, DEFAULT_MAX_INPUT_BYTES) : bytes, contentType)
  const page = extractArticle(html, url, {
    inputTruncated,
    ...(context?.maxChars ? { maxChars: context.maxChars } : {}),
    ...(context?.canonicalAliases ? { canonicalAliases: context.canonicalAliases } : {}),
  })
  recent.set(bytes, { key, page })
  return page
}

/** One article read over http, kept in the shape of the `web` connector. */
async function readArticle(url: string, context: WebTaskContext | undefined, transport: { http: HttpTransport }) {
  const res = await transport.http.request({
    url,
    headers: { accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5" },
  })
  const contentType = headerOf(res.headers, "content-type")
  const raw: FetchedRaw = { url: res.url, ext: extOf(contentType), bytes: res.body, httpStatus: res.status, ...(contentType ? { contentType } : {}) }
  if (res.status >= 200 && res.status < 300 && raw.ext === "html" && res.body.byteLength > 0) {
    const page = readArticleHtml(raw.bytes, contentType, raw.url, context)
    if (page.extraction !== "ok") {
      const cause = page.extraction === "blocked" ? "challenge" : "empty"
      throw new TransportError(cause, cause === "challenge" ? "verification page" : "no article text in the page", { status: raw.httpStatus, url: raw.url, body: raw.bytes, ext: raw.ext, contentType: raw.contentType })
    }
  }
  return { raws: [raw] }
}

/** The article item of a stored read, in the `web` connector's shape. */
async function parseArticle(raw: { bytes: Uint8Array; contentType?: string; url: string }, askedUrl: string, context: WebTaskContext | undefined) {
  if (raw.contentType !== undefined && !HTML_TYPE.test(raw.contentType)) return {}
  const page = readArticleHtml(raw.bytes, raw.contentType, raw.url, context)
  if (page.extraction !== "ok") return {}
  const domain = new URL(page.canonicalUrl).hostname.replace(/^www\./, "")
  const slug = page.author ? authorSlug(page.author) : ""
  const authorRef = slug ? `web:${domain}/${slug}` : undefined
  const contentId = await textFingerprint(page.text)
  const ext: z.infer<typeof WebExt> = {
    site: page.site,
    ...(page.author ? { extractedAuthor: page.author } : {}),
    extraction: "ok",
    ...(page.paywalled ? { paywalled: true } : {}),
    ...(page.notes.length ? { note: page.notes.join(",") } : {}),
  }
  return {
    items: [{
      id: await itemIdFromUrl("web", page.canonicalUrl),
      source: "web",
      ...(context?.sourceInstance ? { sourceInstance: context.sourceInstance } : {}),
      kind: "article" as const,
      url: askedUrl,
      canonicalUrl: page.canonicalUrl,
      ...(contentId ? { contentId } : {}),
      title: page.title,
      text: page.text,
      textTruncated: page.textTruncated,
      ...(page.language ? { language: page.language } : {}),
      wordCount: page.wordCount,
      format: page.wordCount >= 400 ? "long article" : "short article",
      ...(authorRef ? { authorRef } : {}),
      ...(page.publishedAt ? { publishedAt: page.publishedAt } : {}),
      outboundLinks: page.outboundLinks,
      hasMedia: page.hasMedia,
      subjects: context?.subjects ?? [],
      ...(context?.query ? { query: context.query } : {}),
      ext,
    }],
    actors: authorRef
      ? [{ ref: authorRef, displayName: page.author, ...(page.authorUrl ? { profileUrl: page.authorUrl } : {}), audience: [] } as z.input<typeof Actor>]
      : [],
  }
}
