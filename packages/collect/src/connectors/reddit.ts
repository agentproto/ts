/**
 * The `reddit` connector: the hot listing of a subreddit, read from a
 * connected browser session.
 *
 * Planning: one task per source, `options.subreddit` (required) and
 * `options.limit` (default 5, at most 100).
 *
 * Fetch (browser transport only; the engine skips the connector when no
 * browser is configured, so a run without one reports the connector as
 * skipped and goes on): one background tab on the subreddit's `hot`
 * listing. The listing JSON is tried first, as a same-origin `fetchInPage`
 * (`/r/<sub>/hot.json`): when the endpoint answers, the listing is stored
 * as it came. A refusal (403 and the like is what the public JSON
 * endpoints of the site answer to plain clients, session or not) or any
 * unreadable answer falls back to reading the rendered page itself:
 * the transport waits for the site's post elements, and the attributes
 * of each element are read (never a screenshot, never inner text
 * scraping, so the extraction does not depend on the interface language).
 * Both paths give the same stored shape: a listing object whose
 * `data.children[].data` carry the post's fields, so `parse` is one code
 * path. The page read gives the upvote ratio when the rendered element
 * carries it; a field the page does not show is simply absent.
 *
 * Read-only: the browser transport exposes no click or type operation,
 * and only tabs it opened are touched.
 */
import { z } from "zod"
import { type CollectTask, type FetchedRaw, type ParsedItem, type ParsedObservation, defineConnector } from "../connector"
import { type Actor } from "../schemas"
import { TransportError } from "../transport"

export const REDDIT_CONNECTOR_ID = "reddit"

/** What a task carries about where the subreddit came from. */
export interface RedditTaskContext {
  /** Subjects copied onto the items. */
  subjects?: Array<{ label: string; provenance: "query" | "source_tag" | "classifier" }>
}

export const RedditExt = z.object({
  subreddit: z.string(),
  /** Which path of the connector produced the stored listing. */
  listing: z.enum(["json", "page"]),
  /** Share of upvotes, 0 to 1, when the page exposes it. */
  upvoteRatio: z.number().min(0).max(1).optional(),
  /** `text` (a self post), `link`, or `media` (image, video, gallery). */
  postKind: z.enum(["text", "link", "media"]),
  /** Host label the listing shows for a link or media post. */
  domain: z.string().optional(),
  stickied: z.boolean().optional(),
})
export type RedditExt = z.infer<typeof RedditExt>

const SUBREDDIT = /^[A-Za-z0-9][A-Za-z0-9_]{1,30}$/

/** A `reddit` task for a subreddit listing. */
export function redditTask(subreddit: string, limit: number, context: RedditTaskContext = {}): CollectTask {
  return {
    id: `hot:${subreddit}`,
    kind: "listing",
    params: { subreddit, limit, ...(Object.keys(context).length ? { context } : {}) },
  }
}

const intOf = (v: string | null): number | undefined => {
  if (v === null) return undefined
  const n = Number(v.replace(/[\s,].*$/, ""))
  return Number.isFinite(n) ? n : undefined
}

/**
 * The listing JSON of a subreddit, as the page's own endpoint gives it or as
 * the rendered page is read. `parse` works on either.
 */
interface RedditListing {
  data?: { children?: Array<{ data?: Record<string, unknown> }> }
}

/** Reads the rendered listing into the same shape as the JSON endpoint. */
const pageScript = (limit: number): string => `
const own = (el, name) => el.getAttribute(name);
const intOf = (v) => { if (v === null || v === undefined) return undefined; const n = Number(String(v).replace(/[\\s,].*$/, '')); return Number.isFinite(n) ? n : undefined; };
const origin = location.origin;
const children = [...document.querySelectorAll('shreddit-post')].slice(0, ${limit}).map((el) => {
  const permalink = own(el, 'permalink') ? origin + own(el, 'permalink') : location.href;
  const content = own(el, 'content-href');
  const url = content && /^https?:\\/\\//.test(content) ? content : permalink;
  const created = Date.parse(own(el, 'created-timestamp') || '') / 1000;
  const ratio = Number(own(el, 'upvote-ratio'));
  return { data: {
    id: (own(el, 'id') || '').replace(/^t3_/, ''),
    title: own(el, 'post-title') || '',
    score: intOf(own(el, 'score')),
    upvote_ratio: Number.isFinite(ratio) ? ratio : undefined,
    num_comments: intOf(own(el, 'comment-count')),
    author: own(el, 'author') || '',
    permalink,
    url,
    is_self: url === permalink,
    domain: own(el, 'domain') || undefined,
    subreddit: (own(el, 'subreddit-prefixed-name') || '').replace(/^r\\//, ''),
    created: Number.isFinite(created) ? created : undefined
  } };
});
return { data: { children } };
`

export const reddit = defineConnector({
  id: REDDIT_CONNECTOR_ID,
  version: "1",
  transports: ["browser"],
  access: { level: "session", site: "reddit.com" },
  capabilities: ["list"],
  counters: [
    { name: "score", unit: "points", scope: "root", primary: true },
    { name: "comments", unit: "count", scope: "thread" },
  ],
  pace: { delayMs: 4000, maxTasksPerRun: 4 },
  ext: RedditExt,
  /**
   * `collect doctor` opens this page and only a boolean crosses back: the
   * site's own session endpoint answers 200 exactly when the browser holds
   * an open session.
   */
  sessionCheck: {
    url: "https://www.reddit.com/",
    evaluate: "const r = await fetch('/api/v1/me', { credentials: 'include' }); return r.status === 200",
  },

  plan(_recipe, sources) {
    const tasks = new Map<string, CollectTask>()
    // The same subreddit asked twice is one task; its subjects are merged and the
    // larger listing wins, so neither source's request is silently dropped.
    const add = (task: CollectTask) => {
      const known = tasks.get(task.id)
      if (!known) return void tasks.set(task.id, task)
      const a = known.params?.context as RedditTaskContext | undefined
      const b = task.params?.context as RedditTaskContext | undefined
      const subjects = [...(a?.subjects ?? [])]
      for (const s of b?.subjects ?? []) if (!subjects.some((x) => x.label === s.label && x.provenance === s.provenance)) subjects.push(s)
      const limit = Math.max(Number(known.params?.limit ?? 0), Number(task.params?.limit ?? 0))
      tasks.set(task.id, {
        ...known,
        params: { ...known.params, limit, ...(subjects.length ? { context: { ...(b ?? {}), ...(a ?? {}), subjects } } : {}) },
      })
    }
    for (const source of sources) {
      const context: RedditTaskContext = {}
      const subjects = source.queries.map((q) => ({ label: q.subject, provenance: "query" as const }))
      if (subjects.length) context.subjects = subjects
      const subreddit = String(source.options?.subreddit ?? "")
      const limit = limitOf(source.options?.limit)
      if (!SUBREDDIT.test(subreddit)) {
        add({ id: `invalid:${subreddit}`, kind: "listing", params: { subreddit, limit } })
        continue
      }
      add(redditTask(subreddit, limit, context))
    }
    return [...tasks.values()]
  },

  async fetch(task, transport) {
    if (transport.name !== "browser") {
      throw new TransportError("blocked", "the reddit connector reads the site through a connected browser session")
    }
    const subreddit = String(task.params.subreddit)
    if (!SUBREDDIT.test(subreddit)) throw new Error(`invalid subreddit "${subreddit}"`)
    const limit = limitOf(task.params.limit)
    const page = await transport.browser.open(`https://www.reddit.com/r/${subreddit}/hot/?limit=${limit}`)
    try {
      // First path: the listing JSON, same origin, from the connected page.
      const listing = await jsonListing(transport.browser.fetchInPage(page, {
        url: `https://www.reddit.com/r/${subreddit}/hot.json?limit=${limit}&raw_json=1`,
      }))
      if (listing) return rawOf(subreddit, "json", listing)
      // Refused or unreadable: read the rendered page on the same tab.
      await transport.browser.waitFor(page, { selector: "shreddit-post", timeoutMs: 30_000 })
      const read = await transport.browser.evaluate<RedditListing>(page, pageScript(limit))
      const children = read?.data?.children ?? []
      if (!children.length) {
        throw new TransportError("empty", `no posts read on r/${subreddit}: the listing may be empty, private or blocked, or no session is open`)
      }
      return rawOf(subreddit, "page", { data: { children } })
    } finally {
      await transport.browser.close(page)
    }
  },

  parse({ raw, task }) {
    if (raw.httpStatus !== undefined && (raw.httpStatus < 200 || raw.httpStatus >= 300)) return {}
    const body = JSON.parse(new TextDecoder().decode(raw.bytes)) as RedditListing & { subreddit?: string; listing?: "json" | "page" }
    const context = task.params?.context as RedditTaskContext | undefined
    const items: ParsedItem[] = []
    const actors: Array<z.input<typeof Actor>> = []
    const observations: ParsedObservation[] = []
    const seen = new Set<string>()
    for (const child of body.data?.children ?? []) {
      const d = child.data ?? {}
      const id = typeof d.id === "string" && d.id ? `${REDDIT_CONNECTOR_ID}:${d.id}` : undefined
      const title = typeof d.title === "string" ? d.title : undefined
      if (!id || !title) continue
      // The listing JSON carries a root-relative permalink; both paths store one absolute shape.
      const permalink = typeof d.permalink === "string" && d.permalink ? new URL(d.permalink, "https://www.reddit.com").href : undefined
      const rawUrl = typeof d.url === "string" && d.url ? d.url : permalink
      const url = rawUrl ? new URL(rawUrl, "https://www.reddit.com").href : undefined
      const isSelf = d.is_self === true || (url !== undefined && url === permalink)
      const author = typeof d.author === "string" && d.author && d.author !== "[deleted]" ? d.author : undefined
      const authorRef = author ? `${REDDIT_CONNECTOR_ID}:u:${author}` : undefined
      const ratio = typeof d.upvote_ratio === "number" && d.upvote_ratio >= 0 && d.upvote_ratio <= 1 ? d.upvote_ratio : undefined
      const ext: z.input<typeof RedditExt> = {
        subreddit: String(d.subreddit ?? body.subreddit ?? ""),
        listing: body.listing ?? "json",
        ...(ratio !== undefined ? { upvoteRatio: ratio } : {}),
        postKind: isSelf ? "text" : mediaOf(url) ? "media" : "link",
        ...(typeof d.domain === "string" && d.domain ? { domain: d.domain } : {}),
        ...(d.stickied === true ? { stickied: true } : {}),
      }
      items.push({
        id,
        source: REDDIT_CONNECTOR_ID,
        kind: "post" as const,
        ...(permalink ? { url: permalink, canonicalUrl: permalink } : {}),
        ...(url && url !== permalink ? { outboundLinks: [url], links: { target: url } } : {}),
        title,
        ...(authorRef ? { authorRef, submitterRef: authorRef } : {}),
        ...(typeof d.created === "number" && Number.isFinite(d.created) ? { postedAt: new Date(d.created * 1000).toISOString() } : {}),
        subjects: context?.subjects ?? [],
        ext,
      })
      if (authorRef && !seen.has(authorRef)) {
        seen.add(authorRef)
        actors.push({
          ref: authorRef,
          handle: author,
          profileUrl: `https://www.reddit.com/user/${author}/`,
          audience: [],
        })
      }
      observations.push({
        itemId: id,
        metrics: {
          ...(typeof d.score === "number" ? { score: d.score } : {}),
          ...(typeof d.num_comments === "number" ? { comments: d.num_comments } : {}),
        },
      })
    }
    return { items, actors, observations }
  },
})

/** At most this many posts per listing (the site's own listing cap is 100). */
function limitOf(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isInteger(n) || n < 1) return 5
  return Math.min(n, 100)
}

/** The raw of a listing, in the shape `parse` reads. */
function rawOf(subreddit: string, listing: "json" | "page", body: object): { raws: FetchedRaw[] } {
  return {
    raws: [{
      url: `https://www.reddit.com/r/${subreddit}/hot/`,
      ext: "json",
      bytes: new TextEncoder().encode(JSON.stringify({ ...body, subreddit, listing })),
      httpStatus: 200,
    }],
  }
}

/** A 200 answer that parses as a listing with children, else undefined. */
async function jsonListing(p: Promise<{ status: number; body: Uint8Array }>): Promise<RedditListing | undefined> {
  let res: { status: number; body: Uint8Array }
  try {
    res = await p
  } catch {
    return undefined
  }
  if (res.status !== 200) return undefined
  try {
    const parsed = JSON.parse(new TextDecoder().decode(res.body)) as RedditListing
    return Array.isArray(parsed.data?.children) ? parsed : undefined
  } catch {
    return undefined
  }
}

/** Reddit's own media hosts; anything else that is not the permalink is a link. */
function mediaOf(url: string | undefined): boolean {
  if (!url) return false
  try {
    return /(^|\.)redd\.it$|(^|\.)reddit\.com$/i.test(new URL(url).hostname)
  } catch {
    return false
  }
}
