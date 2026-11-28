/**
 * Article extraction from an HTML page: title, main text, author, date,
 * language, canonical URL and the links of the main text. Pure and
 * deterministic: the same bytes and URL always give the same result.
 */
import { canonicalUrl } from "../ids"
import { type HtmlElement, type HtmlNode, collapse, decodeEntities, parseHtml, textOf, walk } from "./html"

export type ExtractionStatus = "ok" | "empty" | "not_html" | "blocked"

/** Fewer words than this in the main text counts as an empty extraction. */
export const MIN_WORDS = 15
/** Default cap on the extracted text, in characters. */
export const DEFAULT_MAX_CHARS = 200_000

export interface ArticleExtraction {
  extraction: ExtractionStatus
  title?: string
  /** Main text, paragraphs separated by a blank line. */
  text: string
  textTruncated: boolean
  wordCount: number
  author?: string
  authorUrl?: string
  /** Calendar day or full timestamp, ISO. */
  publishedAt?: string
  language?: string
  canonicalUrl: string
  site: string
  /** Absolute, canonical, de-duplicated links of the main text. */
  outboundLinks: string[]
  hasMedia: boolean
  /** The page says its full text is behind a paywall. */
  paywalled?: boolean
}

export interface ExtractOptions {
  maxChars?: number
}

const NOISE_TAGS = new Set([
  "script", "style", "noscript", "template", "nav", "footer", "aside", "form", "iframe", "svg", "button",
  "select", "option", "dialog", "canvas", "object", "embed", "menu", "head", "textarea", "input", "label",
])
const NOISE_ROLES = new Set(["navigation", "banner", "complementary", "contentinfo", "search", "dialog", "alert"])
const NOISE_WORDS = [
  "comment", "comments", "comment-list", "commentlist", "disqus", "respond", "sidebar", "side-bar", "nav", "navbar", "navigation",
  "menu", "footer", "masthead", "banner", "cookie", "cookies", "consent", "gdpr", "share", "sharing", "social", "related",
  "recommended", "advert", "advertisement", "ad", "ads", "sponsor", "sponsored", "promo", "popup", "modal", "newsletter",
  "subscribe", "breadcrumb", "breadcrumbs", "pagination", "toolbar", "skip-link", "tag-list", "tags-list", "toc", "hidden",
  "byline", "author", "author-name", "author-info", "author-bio", "about-author", "dateline", "entry-meta", "post-meta",
  "article-meta", "posted-on", "print-only", "sr-only", "visually-hidden",
]
const NOISE_RE = new RegExp(`(?:^|[\\s_-])(?:${NOISE_WORDS.map((w) => w.replace(/-/g, "[-_]?")).join("|")})(?:$|[\\s_-])`, "i")
const POSITIVE_RE = /(?:^|[\s_-])(?:article|content|post|body|entry|story|text|main|page|prose|markdown|docs?)(?:$|[\s_-])/i
const NEGATIVE_RE = /(?:^|[\s_-])(?:foot|footer|header|widget|meta|tool|extra|outer|hero|teaser|summary|list)(?:$|[\s_-])/i
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "dd", "details", "div", "dl", "dt", "fieldset", "figcaption", "figure",
  "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "nav", "ol", "p", "pre", "section",
  "summary", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "ul",
])
const CONTAINER_TAGS = new Set(["div", "section", "article", "main", "td", "body", "blockquote", "figure"])
const MEDIA_TAGS = new Set(["img", "video", "picture", "audio"])

const idClass = (el: HtmlElement): string => `${el.attrs.class ?? ""} ${el.attrs.id ?? ""}`

function isNoise(el: HtmlElement): boolean {
  if (NOISE_TAGS.has(el.tag)) return true
  if ("hidden" in el.attrs || el.attrs["aria-hidden"] === "true") return true
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.attrs.style ?? "")) return true
  if (el.attrs.role && NOISE_ROLES.has(el.attrs.role.toLowerCase())) return true
  if (el.tag === "header") {
    for (let p = el.parent; p; p = p.parent) if (p.tag === "article" || p.tag === "main") return false
    return true
  }
  if (el.tag === "body" || el.tag === "html" || el.tag === "main" || el.tag === "article" || el.tag === "#root") return false
  const marks = idClass(el)
  return marks.trim() !== "" && NOISE_RE.test(marks)
}

interface Metrics {
  text: number
  link: number
}

/** Text and link-text length of every element, noise excluded. */
function measure(root: HtmlElement): Map<HtmlElement, Metrics> {
  const out = new Map<HtmlElement, Metrics>()
  const visit = (el: HtmlElement, inLink: boolean): Metrics => {
    const m: Metrics = { text: 0, link: 0 }
    if (isNoise(el)) {
      out.set(el, m)
      return m
    }
    const link = inLink || el.tag === "a"
    for (const c of el.children) {
      if (c.type === "text") {
        const len = collapse(c.value).length
        m.text += len
        if (link) m.link += len
      } else {
        const cm = visit(c, link)
        m.text += cm.text
        m.link += cm.link
      }
    }
    out.set(el, m)
    return m
  }
  visit(root, false)
  return out
}

const hasBlockChild = (el: HtmlElement): boolean => el.children.some((c) => c.type === "element" && BLOCK_TAGS.has(c.tag))

function baseScore(el: HtmlElement): number {
  let s = 0
  switch (el.tag) {
    case "article": s += 8; break
    case "main": s += 6; break
    case "div": case "section": s += 2; break
    case "blockquote": s -= 2; break
    case "ul": case "ol": case "li": case "form": s -= 3; break
  }
  const marks = idClass(el)
  if (NEGATIVE_RE.test(marks)) s -= 10
  if (POSITIVE_RE.test(marks)) s += 10
  return s
}

function pickMain(body: HtmlElement, metrics: Map<HtmlElement, Metrics>): { top: HtmlElement; members?: Set<HtmlElement> } {
  const scores = new Map<HtmlElement, number>()
  const add = (el: HtmlElement | undefined, points: number) => {
    if (!el || el.tag === "#root" || el.tag === "html") return
    if (!scores.has(el)) scores.set(el, baseScore(el))
    scores.set(el, scores.get(el)! + points)
  }
  for (const el of walk(body)) {
    if (isNoise(el)) continue
    const paragraph = el.tag === "p" || el.tag === "pre" || (el.tag === "blockquote" && !hasBlockChild(el)) || (el.tag === "div" && !hasBlockChild(el))
    if (!paragraph) continue
    // Skip paragraphs that live inside noise.
    let hidden = false
    for (let p = el.parent; p; p = p.parent) if (isNoise(p)) hidden = true
    if (hidden) continue
    const text = collapse(textOf(el))
    if (text.length < 25) continue
    const commas = (text.match(/[,،、，]/g) ?? []).length
    const points = 1 + commas + Math.min(Math.floor(text.length / 100), 3)
    // Every ancestor gets a share that shrinks with distance, so an article
    // split into many small containers still adds up in the container above.
    let level = 0
    for (let a = el.parent; a; a = a.parent, level++) add(a, points / (level === 0 ? 1 : level === 1 ? 2 : level * 3))
  }
  let top: HtmlElement | undefined
  let best = -Infinity
  for (const [el, raw] of scores) {
    if (!CONTAINER_TAGS.has(el.tag) && el.tag !== "body") continue
    const m = metrics.get(el)
    const density = m && m.text > 0 ? m.link / m.text : 1
    const final = raw * (1 - density)
    if (final > best) {
      best = final
      top = el
    }
  }
  if (!top) return { top: body }
  // Pull in siblings that score close to the winner (an article split in sections).
  const parent = top.parent
  if (!parent) return { top }
  const members = new Set<HtmlElement>([top])
  for (const sib of parent.children) {
    if (sib.type !== "element" || sib === top || isNoise(sib)) continue
    const sm = metrics.get(sib)
    const density = sm && sm.text > 0 ? sm.link / sm.text : 1
    const sScore = (scores.get(sib) ?? 0) * (1 - density)
    if (sScore >= Math.max(10, best * 0.2) || (sib.tag === "p" && (sm?.text ?? 0) > 80 && density < 0.25)) members.add(sib)
  }
  return members.size > 1 ? { top: parent, members } : { top }
}

interface Block {
  text: string
  links: string[]
}

function renderBlocks(
  main: { top: HtmlElement; members?: Set<HtmlElement> },
  metrics: Map<HtmlElement, Metrics>,
  titleKey: string | undefined,
  linkOf: (href: string) => string | undefined,
): { blocks: Block[]; hasMedia: boolean } {
  const blocks: Block[] = []
  let cur = ""
  let curLinks: string[] = []
  let hasMedia = false
  const flush = () => {
    const text = cur.replace(/[ \t\r\f\v ]+/g, " ").replace(/ ?\n ?/g, "\n").trim()
    if (text) blocks.push({ text, links: curLinks })
    cur = ""
    curLinks = []
  }
  const dropped = (el: HtmlElement): boolean => {
    if (isNoise(el)) return true
    const m = metrics.get(el)
    if (!m || m.text === 0) return false
    const density = m.link / m.text
    if (["ul", "ol", "div", "section", "table", "dl"].includes(el.tag) && density > 0.5 && (m.text < 400 || el.tag === "ul" || el.tag === "ol")) return true
    if (el.tag === "p" && density > 0.9 && m.text < 80) return true
    return false
  }
  const visit = (node: HtmlNode, inLink: boolean): void => {
    if (node.type === "text") {
      cur += node.value.replace(/\s+/g, " ")
      return
    }
    const el = node
    if (MEDIA_TAGS.has(el.tag)) hasMedia = true
    if (dropped(el)) return
    if (el.tag === "br") {
      cur += "\n"
      return
    }
    if (el.tag === "pre") {
      flush()
      const raw = textOf(el).replace(/\s+$/, "").replace(/^\n+/, "")
      if (raw.trim()) blocks.push({ text: raw, links: [] })
      return
    }
    if (el.tag === "h1" && titleKey && collapse(textOf(el)).toLowerCase() === titleKey) return
    const block = BLOCK_TAGS.has(el.tag)
    if (block) flush()
    if (el.tag === "li") cur += "- "
    if (el.tag === "a" && el.attrs.href !== undefined) {
      const link = linkOf(el.attrs.href)
      if (link) curLinks.push(link)
    }
    for (const c of el.children) visit(c, inLink || el.tag === "a")
    if (block) flush()
  }
  if (main.members) {
    for (const c of main.top.children) if (c.type === "text" ? false : main.members.has(c)) visit(c, false)
  } else {
    for (const c of main.top.children) visit(c, false)
  }
  flush()
  return { blocks, hasMedia }
}

function countWords(text: string): number {
  const spaced = text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, " $& ")
  return (spaced.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) ?? []).length
}

const normalizeHost = (host: string): string => host.toLowerCase().replace(/^www\./, "")

function sameSite(a: string, b: string): boolean {
  try {
    const x = normalizeHost(new URL(a).hostname)
    const y = normalizeHost(new URL(b).hostname)
    return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`)
  } catch {
    return false
  }
}

/** A calendar day or a full timestamp, or `undefined` when the value is not a date. */
export function normalizeDate(value: string | undefined): string | undefined {
  if (!value) return undefined
  const v = value.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return Number.isNaN(Date.parse(v)) ? undefined : v
  const iso = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?(\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(v)
  if (iso) {
    const tz = iso[5] ? (iso[5].toUpperCase() === "Z" ? "Z" : iso[5].includes(":") ? iso[5] : `${iso[5].slice(0, 3)}:${iso[5].slice(3)}`) : "Z"
    const out = `${iso[1]}T${iso[2]}${iso[3] ?? ":00"}${tz}`
    return Number.isNaN(Date.parse(out)) ? undefined : out
  }
  const t = Date.parse(v)
  return Number.isNaN(t) ? undefined : new Date(t).toISOString()
}

function languageOf(value: string | undefined): string | undefined {
  const m = /^([a-z]{2,3})(?:[-_][a-z0-9]+)*$/i.exec((value ?? "").trim())
  return m ? m[1]!.toLowerCase() : undefined
}

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])

type Json = Record<string, unknown>

function jsonLdObjects(root: HtmlElement): Json[] {
  const found: Json[] = []
  const push = (v: unknown, depth: number): void => {
    if (depth > 6 || !v || typeof v !== "object") return
    if (Array.isArray(v)) return void v.forEach((x) => push(x, depth + 1))
    const obj = v as Json
    found.push(obj)
    if (obj["@graph"]) push(obj["@graph"], depth + 1)
  }
  for (const el of walk(root)) {
    if (el.tag !== "script" || !/ld\+json/i.test(el.attrs.type ?? "")) continue
    try {
      push(JSON.parse(el.children.map((c) => (c.type === "text" ? c.value : "")).join("").trim()), 0)
    } catch {
      // A broken block is ignored.
    }
  }
  return found
}

const ARTICLE_TYPE = /(?:^|[:/])(?:News|Blog|Scholarly|Tech|Social|Live)?(?:Article|Posting|Report)$/

function hasArticleType(o: Json): boolean {
  return asArray(o["@type"] as string | string[] | undefined).some((t) => typeof t === "string" && ARTICLE_TYPE.test(t))
}

function nameOf(v: unknown): string | undefined {
  if (typeof v === "string") return v
  if (v && typeof v === "object") {
    const o = v as Json
    if (typeof o.name === "string") return o.name
  }
  return undefined
}

function cleanName(raw: string | undefined, fromByline: boolean): string | undefined {
  if (!raw) return undefined
  let s = collapse(decodeEntities(raw)).replace(/^(?:\p{L}+\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+\p{L}+\s+\d{4})\s*[·•|\u2013\u2014,-]?\s*/u, "").replace(/^(?:written\s+by|posted\s+by|published\s+by|by|par|von|por)\s*[:\s]\s*/i, "")
  s = s.split(/\s+[|•·\u2013\u2014]\s+|\s+-\s+/)[0]!
  if (fromByline) s = s.split(/,|\s+(?:on|le|am)\s+\d|\s+\d/)[0]!
  s = s.trim()
  if (/^(?:by|par|von|por)$/i.test(s) || /^\d|\bago\b/i.test(s)) return undefined
  if (s.length < 2 || s.length > 80 || /https?:|@|[<>{}]/.test(s) || s.split(" ").length > 6) return undefined
  if (/^(?:admin|administrator|staff|editor|editors|posted|share|follow)$/i.test(s) && fromByline) return undefined
  return s
}

export function authorSlug(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
}

/** Text of a byline element: no buttons, icons, times or scripts, and a space between elements. */
function labelText(node: HtmlNode): string {
  if (node.type === "text") return node.value
  if (["button", "svg", "time", "script", "style", "noscript", "form", "select"].includes(node.tag)) return " "
  return ` ${node.children.map(labelText).join("")} `
}

const isByline = (el: HtmlElement): boolean => /(?:^|[\s_-])(?:byline|author|author-name|authorname|writer)(?:$|[\s_-])/i.test(idClass(el)) && !/(?:bio|box|list|avatar|image|photo)/i.test(idClass(el))

export function extractArticle(html: string, pageUrl: string, options: ExtractOptions = {}): ArticleExtraction {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const root = parseHtml(html)

  const meta = new Map<string, string>()
  const links: Array<{ rel: string; href: string }> = []
  let docLang: string | undefined
  let titleTag: string | undefined
  let baseHref: string | undefined
  let body: HtmlElement | undefined
  const h1s: string[] = []
  const times: Array<{ value: string; inArticle: boolean }> = []
  const authorLinks: Array<{ name?: string; href?: string }> = []
  const bylines: string[] = []
  const itempropAuthors: string[] = []
  for (const el of walk(root)) {
    switch (el.tag) {
      case "html":
        docLang ??= el.attrs.lang
        break
      case "body":
        body ??= el
        break
      case "meta": {
        const key = (el.attrs.property ?? el.attrs.name ?? el.attrs.itemprop ?? el.attrs["http-equiv"] ?? "").toLowerCase()
        const content = el.attrs.content
        if (key && content !== undefined && !meta.has(key)) meta.set(key, content)
        break
      }
      case "link":
        if (el.attrs.rel && el.attrs.href) links.push({ rel: el.attrs.rel.toLowerCase(), href: el.attrs.href })
        break
      case "base":
        baseHref ??= el.attrs.href
        break
      case "title":
        titleTag ??= collapse(textOf(el))
        break
      case "h1":
        if (!isNoise(el)) h1s.push(collapse(textOf(el)))
        break
      case "time":
        if (el.attrs.datetime) {
          let inArticle = false
          for (let p = el.parent; p; p = p.parent) {
            if (isNoise(p)) {
              inArticle = false
              break
            }
            if (p.tag === "article" || p.tag === "main") inArticle = true
          }
          let noisy = false
          for (let p: HtmlElement | undefined = el; p; p = p.parent) if (p.tag === "footer" || p.tag === "nav" || p.tag === "aside") noisy = true
          if (!noisy) times.push({ value: el.attrs.datetime, inArticle })
        }
        break
    }
    if (el.tag === "a" && /(?:^|\s)author(?:\s|$)/i.test(el.attrs.rel ?? "")) authorLinks.push({ name: collapse(textOf(el)), href: el.attrs.href })
    if (el.attrs.itemprop?.toLowerCase() === "author" && el.tag !== "meta" && el.tag !== "link") {
      const named = [...walk(el)].find((c) => c.attrs.itemprop?.toLowerCase() === "name")
      itempropAuthors.push(collapse(labelText(named ?? el)))
    } else if (el.tag !== "html" && el.tag !== "body" && isByline(el) && !isNoiseAncestor(el)) {
      bylines.push(collapse(labelText(el)))
    }
  }

  let base = pageUrl
  if (baseHref) {
    try {
      base = new URL(baseHref, pageUrl).href
    } catch {
      base = pageUrl
    }
  }
  const resolve = (href: string): string | undefined => {
    try {
      return new URL(href.trim(), base).href
    } catch {
      return undefined
    }
  }

  const ld = jsonLdObjects(root)
  const article = ld.find(hasArticleType)

  // Canonical URL: the declared one when it stays on the same site.
  const pageCanonical = canonicalUrl(pageUrl)
  const declared = links.find((l) => l.rel.split(/\s+/).includes("canonical"))
  let canonical = pageCanonical
  if (declared) {
    const abs = resolve(declared.href)
    if (abs && /^https?:/i.test(abs) && sameSite(abs, pageUrl)) canonical = canonicalUrl(abs)
  }

  const site = collapse(meta.get("og:site_name") ?? "") || normalizeHost(safeHost(pageUrl))

  // Title.
  let title = collapse(meta.get("og:title") ?? "") || undefined
  if (!title && titleTag) {
    title = titleTag
    for (const sep of [" | ", " - ", " \u2013 ", " \u2014 ", " · ", " :: "]) {
      const at = title.lastIndexOf(sep)
      if (at > 0 && collapse(title.slice(at + sep.length)).toLowerCase() === site.toLowerCase()) {
        title = title.slice(0, at).trim()
        break
      }
    }
  }
  title ||= h1s.find(Boolean) || undefined

  const lang = languageOf(docLang) ?? languageOf(meta.get("og:locale")) ?? languageOf(meta.get("content-language")) ?? languageOf(meta.get("language"))

  // Main text.
  const bodyEl = body ?? root
  const metrics = measure(bodyEl)
  const main = pickMain(bodyEl, metrics)
  const titleKey = title?.toLowerCase()
  const seen = new Set<string>()
  const linkOf = (href: string): string | undefined => {
    if (href.trim().startsWith("#")) return undefined
    const abs = resolve(href)
    if (!abs || !/^https?:/i.test(abs)) return undefined
    const c = canonicalUrl(abs)
    if (c === pageCanonical || c === canonical) return undefined
    return c
  }
  const { blocks, hasMedia } = renderBlocks(main, metrics, titleKey, linkOf)

  // Cap the text on a paragraph boundary when possible.
  let text = ""
  let kept = 0
  let truncated = false
  for (const b of blocks) {
    const next = kept === 0 ? b.text : `${text}\n\n${b.text}`
    if (next.length > maxChars) {
      truncated = true
      if (kept === 0) {
        const cut = b.text.slice(0, maxChars)
        const space = cut.lastIndexOf(" ")
        text = (space > maxChars * 0.8 ? cut.slice(0, space) : cut).trimEnd()
      }
      break
    }
    text = next
    kept++
  }
  const outbound: string[] = []
  for (const b of blocks.slice(0, truncated && kept === 0 ? 1 : kept)) {
    for (const l of b.links) {
      if (seen.has(l)) continue
      seen.add(l)
      outbound.push(l)
    }
  }

  // Author.
  let author: string | undefined
  let authorUrl: string | undefined
  for (const cand of [
    ...asArray(article?.author as unknown).map((a) => cleanName(nameOf(a), false)),
    cleanName(meta.get("author"), false),
    cleanName(meta.get("article:author"), false),
    cleanName(meta.get("parsely-author"), false),
    cleanName(meta.get("dc.creator"), false),
    cleanName(meta.get("citation_author"), false),
  ]) {
    if (cand) {
      author = cand
      break
    }
  }
  if (!author) {
    for (const a of authorLinks) {
      const n = cleanName(a.name, true)
      if (n) {
        author = n
        break
      }
    }
  }
  if (!author) {
    for (const t of [...itempropAuthors, ...bylines]) {
      const n = cleanName(t, true)
      if (n) {
        author = n
        break
      }
    }
  }
  if (!author) {
    for (const b of blocks.slice(0, 3)) {
      const m = /^(?:by|par|von)\s+(\p{Lu}[\p{L}'’.-]*(?:\s+\p{Lu}[\p{L}'’.-]*){0,3})/u.exec(b.text)
      if (m) {
        author = cleanName(m[1], true)
        if (author) break
      }
    }
  }
  if (author) {
    const withHref = authorLinks.find((a) => a.href && cleanName(a.name, true) === author) ?? authorLinks.find((a) => a.href)
    const abs = withHref?.href ? resolve(withHref.href) : undefined
    if (abs && /^https?:/i.test(abs)) authorUrl = abs
  }

  // Publication date.
  const timeCandidates = [...times.filter((t) => t.inArticle), ...times.filter((t) => !t.inArticle)].map((t) => t.value)
  const publishedAt = [
    meta.get("article:published_time"),
    meta.get("og:article:published_time"),
    typeof article?.datePublished === "string" ? article.datePublished : undefined,
    meta.get("datepublished"),
    meta.get("date"),
    meta.get("pubdate"),
    meta.get("publish-date"),
    meta.get("dc.date"),
    meta.get("dc.date.issued"),
    meta.get("parsely-pub-date"),
    meta.get("sailthru.date"),
    ...timeCandidates,
  ]
    .map(normalizeDate)
    .find((d) => d !== undefined)

  const free = article?.isAccessibleForFree
  const paywalled = free === false || (typeof free === "string" && free.toLowerCase() === "false") ? true : undefined

  const wordCount = countWords(text)
  return {
    extraction: wordCount < MIN_WORDS ? "empty" : "ok",
    ...(title ? { title } : {}),
    text,
    textTruncated: truncated,
    wordCount,
    ...(author ? { author } : {}),
    ...(authorUrl ? { authorUrl } : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(lang ? { language: lang } : {}),
    canonicalUrl: canonical,
    site,
    outboundLinks: outbound,
    hasMedia,
    ...(paywalled ? { paywalled } : {}),
  }
}

function isNoiseAncestor(el: HtmlElement): boolean {
  for (let p: HtmlElement | undefined = el; p; p = p.parent) {
    if (p.tag === "footer" || p.tag === "nav" || p.tag === "aside") return true
    if (p !== el && /(?:^|[\s_-])(?:comments?|sidebar|related|disqus)(?:$|[\s_-])/i.test(idClass(p))) return true
  }
  return false
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ""
  }
}

/** Decode page bytes to text: BOM, then the header charset, then a `<meta charset>` sniff, then UTF-8. */
export function decodeHtml(bytes: Uint8Array, contentType?: string): string {
  const labelOf = (s: string | undefined): string | undefined => (s ? /charset\s*=\s*["']?([\w:.-]+)/i.exec(s)?.[1] : undefined)
  let label: string | undefined
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = "utf-8"
  else if (bytes[0] === 0xff && bytes[1] === 0xfe) label = "utf-16le"
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = "utf-16be"
  label ??= labelOf(contentType)
  if (!label) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048))
    label = /<meta[^>]+charset\s*=\s*["']?([\w:.-]+)/i.exec(head)?.[1]
  }
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes)
  } catch {
    return new TextDecoder("utf-8").decode(bytes)
  }
}
