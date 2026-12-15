/**
 * Article extraction from an HTML page: title, main text, author, date,
 * language, canonical URL and the links of the main text. Pure and
 * deterministic: the same bytes and URL always give the same result, and the
 * work is bounded (input size, node count, link count, output size).
 */
import { z } from "zod"
import { canonicalUrl } from "../ids"
import { DEFAULT_MAX_NODES, DEFAULT_MAX_PARSE_OPS, type HtmlElement, type HtmlNode, collapse, parseHtml, rawTextOf, textOf, walk } from "./html"

export type ExtractionStatus = "ok" | "empty" | "not_html" | "blocked"

/** Fewer words than this in the main text counts as an empty extraction. */
export const MIN_WORDS = 15
/** Default cap on the extracted text, in characters. */
export const DEFAULT_MAX_CHARS = 200_000
/** Default cap on the HTML read, in bytes. */
export const DEFAULT_MAX_INPUT_BYTES = 5 * 1024 * 1024
/** Default cap on the outbound links kept. */
export const DEFAULT_MAX_LINKS = 1000
/** Longest base URL or resolved link kept, in characters; a longer one is skipped. */
export const MAX_URL_LENGTH = 2048
/** Default cap on the total length of the retained link URLs. */
export const DEFAULT_MAX_LINK_BYTES = 1024 * 1024

export interface ArticleExtraction {
  extraction: ExtractionStatus
  title?: string
  /** Main text, paragraphs separated by a blank line. */
  text: string
  textTruncated: boolean
  wordCount: number
  author?: string
  authorUrl?: string
  /** Calendar day or full timestamp, ISO. A timestamp with no zone is read as UTC. */
  publishedAt?: string
  language?: string
  canonicalUrl: string
  site: string
  /** Absolute, canonical, de-duplicated links of the main text. */
  outboundLinks: string[]
  hasMedia: boolean
  /** The page says its full text is behind a paywall. */
  paywalled?: boolean
  /** The page is a verification or challenge page (the status is then `blocked`). */
  challenge: boolean
  /** Why the result is cut or partial: `input_truncated`, `node_cap`, `too_complex`, `text_cap`, `link_cap`, `link_bytes_cap`, `base_ignored`, `url_too_long`. */
  notes: string[]
}

export interface ExtractOptions {
  maxChars?: number
  maxNodes?: number
  maxLinks?: number
  /** Most characters of retained link URLs, all together (default 1 MiB). */
  maxLinkBytes?: number
  /** Most tree operations the HTML parser may make before the page is given up as too tangled. */
  maxParseOps?: number
  /** The caller already cut the input at its byte cap. */
  inputTruncated?: boolean
  /** Hosts, besides the page's own, that a `rel=canonical` may point to. */
  canonicalAliases?: readonly string[]
}

const NOISE_TAGS = new Set([
  "script", "style", "noscript", "template", "nav", "footer", "aside", "iframe", "svg", "button",
  "select", "option", "dialog", "canvas", "object", "embed", "menu", "head", "textarea", "input", "label",
])
const NOISE_ROLES = new Set(["navigation", "banner", "complementary", "contentinfo", "search", "dialog", "alert"])
const NOISE_WORDS = [
  "comment", "comments", "comment-list", "commentlist", "disqus", "respond", "sidebar", "side-bar", "nav", "navbar", "navigation",
  "menu", "footer", "masthead", "banner", "cookie", "cookies", "consent", "gdpr", "share", "sharing", "social", "related",
  "recommended", "advert", "advertisement", "ad", "ads", "sponsor", "sponsored", "promo", "popup", "modal", "newsletter",
  "subscribe", "subscription", "paywall", "regwall", "breadcrumb", "breadcrumbs", "pagination", "toolbar", "skip-link",
  "tag-list", "tags-list", "toc", "hidden", "byline", "author", "author-name", "author-info", "author-bio", "about-author",
  "dateline", "entry-meta", "post-meta", "article-meta", "posted-on", "print-only", "sr-only", "visually-hidden",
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

function hasAncestor(el: HtmlElement, tags: string[]): boolean {
  for (let p = el.parent; p; p = p.parent) if (tags.includes(p.tag)) return true
  return false
}

/** Forms that are page furniture: search, login, sign-up, contact and comment forms. */
const FURNITURE_FORM = /search|log-?in|sign-?in|sign-?up|regist|contact|comment|subscri|newsletter/i

function isNoise(el: HtmlElement): boolean {
  if (NOISE_TAGS.has(el.tag)) return true
  if (el.tag === "form" && FURNITURE_FORM.test(`${idClass(el)} ${el.attrs.action ?? ""}`)) return true
  if ("hidden" in el.attrs || el.attrs["aria-hidden"] === "true") return true
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.attrs.style ?? "")) return true
  if (el.attrs.role && NOISE_ROLES.has(el.attrs.role.toLowerCase())) return true
  if (el.tag === "header") return !hasAncestor(el, ["article", "main"])
  if (el.tag === "body" || el.tag === "html" || el.tag === "#root") return false
  // The page's own article or main is the content; one nested inside it is judged like any block.
  if ((el.tag === "main" || el.tag === "article") && !hasAncestor(el, ["article", "main"])) return false
  const marks = idClass(el)
  return marks.trim() !== "" && NOISE_RE.test(marks)
}

/** Tags whose subtree is never read: furniture and non-content. (`head` and `script` stay: they carry the metadata.) */
const SKIP_TAGS = new Set(["nav", "footer", "aside", "iframe", "svg", "button", "select", "dialog", "canvas", "object", "embed", "menu", "style", "template", "noscript", "textarea"])
/** Words that name page furniture. The byline and date words of NOISE_WORDS are left out: their text is still read for the author and date. */
const KEEP_FOR_META = new Set(["byline", "author", "author-name", "author-info", "author-bio", "about-author", "dateline", "entry-meta", "post-meta", "article-meta", "posted-on"])
const SKIP_RE = new RegExp(`(?:^|[\\s_-])(?:${NOISE_WORDS.filter((w) => !KEEP_FOR_META.has(w)).map((w) => w.replace(/-/g, "[-_]?")).join("|")})(?:$|[\\s_-])`, "i")

/**
 * Whether the copy of the page leaves this element's content out, so the node
 * budget goes to the article: navigation, footers, asides, comments, related
 * lists, share bars, hidden elements.
 */
function skipSubtree(el: HtmlElement): boolean {
  if (SKIP_TAGS.has(el.tag)) return true
  if (el.tag === "form" && FURNITURE_FORM.test(`${idClass(el)} ${el.attrs.action ?? ""}`)) return true
  if (el.tag === "head" || el.tag === "script" || el.tag === "html" || el.tag === "body" || el.tag === "#root") return false
  if ("hidden" in el.attrs || el.attrs["aria-hidden"] === "true") return true
  if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test(el.attrs.style ?? "")) return true
  if (el.attrs.role && NOISE_ROLES.has(el.attrs.role.toLowerCase())) return true
  if (el.tag === "header") return !hasAncestor(el, ["article", "main"])
  if ((el.tag === "main" || el.tag === "article") && !hasAncestor(el, ["article", "main"])) return false
  const marks = idClass(el)
  return marks.trim() !== "" && SKIP_RE.test(marks)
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
    if (el.dead) {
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

interface Main {
  top: HtmlElement
  members?: Set<HtmlElement>
}

function pickMain(body: HtmlElement, metrics: Map<HtmlElement, Metrics>): Main {
  const scores = new Map<HtmlElement, number>()
  const add = (el: HtmlElement | undefined, points: number) => {
    if (!el || el.tag === "#root" || el.tag === "html") return
    if (!scores.has(el)) scores.set(el, baseScore(el))
    scores.set(el, scores.get(el)! + points)
  }
  for (const el of walk(body)) {
    if (el.dead) continue
    const paragraph = el.tag === "p" || el.tag === "pre" || (el.tag === "blockquote" && !hasBlockChild(el)) || (el.tag === "div" && !hasBlockChild(el))
    if (!paragraph) continue
    const m = metrics.get(el)
    if (!m || m.text < 25) continue
    const text = collapse(textOf(el))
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
    if (sib.type !== "element" || sib === top || sib.dead) continue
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
  /** Characters of the block that sit inside a link. */
  linkChars: number
}

interface Rendered {
  blocks: Block[]
  hasMedia: boolean
  /** Rendering stopped because the output cap was reached. */
  full: boolean
  linkCapped: boolean
}

function renderBlocks(
  main: Main,
  metrics: Map<HtmlElement, Metrics>,
  titleKey: string | undefined,
  linkOf: (href: string) => string | undefined,
  maxChars: number,
  maxLinks: number,
): Rendered {
  const blocks: Block[] = []
  let cur = ""
  let curLinks: string[] = []
  let curLinkChars = 0
  let hasMedia = false
  let total = 0
  let full = false
  // A memory guard only: the link budget itself is charged later, on the blocks that are kept.
  const guard = Math.max(maxLinks * 8, 5000)
  let seenCount = 0
  const seenAny = new Set<string>()
  let linkCapped = false
  const flush = () => {
    const text = cur.replace(/[ \t\r\f\v ]+/g, " ").replace(/ ?\n ?/g, "\n").trim()
    if (text) {
      blocks.push({ text, links: curLinks, linkChars: Math.min(curLinkChars, text.length) })
      total += text.length + 2
      if (total > maxChars) full = true
    }
    cur = ""
    curLinks = []
    curLinkChars = 0
  }
  const addLink = (href: string | undefined, into: string[]) => {
    if (href === undefined) return
    const link = linkOf(href)
    if (!link) return
    if (into.includes(link)) return
    if (!seenAny.has(link)) {
      if (seenCount >= guard) {
        linkCapped = true
        return
      }
      seenCount++
      seenAny.add(link)
    }
    into.push(link)
  }
  const dropped = (el: HtmlElement): boolean => {
    if (el.dead) return true
    const m = metrics.get(el)
    if (!m || m.text === 0) return false
    const density = m.link / m.text
    if (["ul", "ol", "div", "section", "table", "dl"].includes(el.tag) && density > 0.5 && (m.text < 400 || el.tag === "ul" || el.tag === "ol")) return true
    if (el.tag === "p" && density > 0.9 && m.text < 80) return true
    return false
  }
  const visit = (node: HtmlNode, inLink: boolean): void => {
    if (full) return
    if (node.type === "text") {
      const t = node.value.replace(/\s+/g, " ")
      cur += t
      if (inLink) curLinkChars += t.trim().length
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
      // Whitespace is kept, hidden and noise elements are not read, links are kept.
      const links: string[] = []
      const linked = { chars: 0 }
      const raw = preText(el, (href) => addLink(href, links), linked, false).trimEnd().replace(/^\n+/, "")
      if (raw.trim()) {
        blocks.push({ text: raw, links, linkChars: Math.min(linked.chars, raw.length) })
        total += raw.length + 2
        if (total > maxChars) full = true
      }
      return
    }
    if (el.tag === "h1" && titleKey && collapse(textOf(el)).toLowerCase() === titleKey) return
    const block = BLOCK_TAGS.has(el.tag)
    if (block) flush()
    if (el.tag === "li") cur += "- "
    if (el.tag === "a") addLink(el.attrs.href, curLinks)
    for (const c of el.children) visit(c, inLink || el.tag === "a")
    if (block) flush()
  }
  const roots = main.members ? main.top.children.filter((c) => c.type === "element" && main.members!.has(c)) : main.top.children
  for (const c of roots) visit(c, false)
  flush()
  return { blocks, hasMedia, full, linkCapped }
}

/** Text of a `<pre>`: whitespace kept, noise left out; the visible text inside links is counted into `linked`. */
function preText(node: HtmlNode, onLink: (href: string | undefined) => void, linked: { chars: number }, inLink: boolean): string {
  if (node.type === "text") {
    if (inLink) linked.chars += node.value.trim().length
    return node.value
  }
  if (node.dead) return ""
  if (node.tag === "br") return "\n"
  if (node.tag === "a") onLink(node.attrs.href)
  return node.children.map((c) => preText(c, onLink, linked, inLink || node.tag === "a")).join("")
}

function countWords(text: string): number {
  const spaced = text.replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, " $& ")
  return (spaced.match(/[\p{L}\p{N}][\p{L}\p{N}'’_-]*/gu) ?? []).length
}

const hostKey = (host: string): string => host.toLowerCase().replace(/^www\./, "")

function safeHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ""
  }
}

const dateOrTimestamp = z.union([z.iso.date(), z.iso.datetime({ offset: true })])

function validDay(y: number, m: number, d: number): boolean {
  if (y < 1000 || m < 1 || m > 12 || d < 1) return false
  return d <= new Date(Date.UTC(y, m, 0)).getUTCDate()
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

/**
 * A text date is read only in a shape that is recognised (a spelled-out month,
 * `YYYY-M-D`, `YYYY/M/D` or `M/D/YYYY`), and its day, month, time and zone
 * offset must exist before the date is converted (no "30 Feb", no hour 25).
 */
function textDateIsReal(v: string): boolean {
  const monthOf = (name: string) => MONTHS.indexOf(name.slice(0, 3).toLowerCase()) + 1
  const dmy = /\b(\d{1,2})(?:st|nd|rd|th)?[\s-]+([A-Za-z]{3,9})\.?,?[\s-]+(\d{4})\b/.exec(v)
  const mdy = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/.exec(v)
  const ymd = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(v)
  const slash = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/.exec(v)
  const parts = dmy ? [+dmy[1]!, monthOf(dmy[2]!), +dmy[3]!] : mdy ? [+mdy[2]!, monthOf(mdy[1]!), +mdy[3]!] : ymd ? [+ymd[3]!, +ymd[2]!, +ymd[1]!] : slash ? [+slash[2]!, +slash[1]!, +slash[3]!] : undefined
  if (!parts || !validDay(parts[2]!, parts[1]!, parts[0]!)) return false
  const time = /\b(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(v)
  if (time && !(+time[1]! <= 23 && +time[2]! <= 59 && +(time[3] ?? 0) <= 59)) return false
  const offset = /\s[+-](\d{2}):?(\d{2})\b/.exec(v)
  return !offset || (+offset[1]! <= 23 && +offset[2]! <= 59)
}

/**
 * A calendar day or a full timestamp, or `undefined` when the value is not a
 * real date. A timestamp with no zone is read as UTC, never in the host's
 * local time; a text date (not ISO) is only read when it names its zone.
 */
export function normalizeDate(value: string | undefined): string | undefined {
  if (!value) return undefined
  const v = value.trim()
  let out: string | undefined
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v)
  const full = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(v)
  if (day) {
    if (validDay(+day[1]!, +day[2]!, +day[3]!)) out = v
  } else if (full) {
    const [, y, mo, d, h, mi, s, tzRaw] = full
    let tz = "Z"
    let tzOk = true
    if (tzRaw && tzRaw.toUpperCase() !== "Z") {
      const t = tzRaw.replace(":", "")
      tz = `${t.slice(0, 3)}:${t.slice(3)}`
      tzOk = +t.slice(1, 3) <= 23 && +t.slice(3) <= 59
    }
    if (tzOk && validDay(+y!, +mo!, +d!) && +h! <= 23 && +mi! <= 59 && +(s ?? 0) <= 59) out = `${y}-${mo}-${d}T${h}:${mi}:${s ?? "00"}${tz}`
  } else if (/(?:\b(?:GMT|UTC|UT)\b|[+-]\d{2}:?\d{2}\b|\dZ$)/.test(v) && textDateIsReal(v)) {
    const t = Date.parse(v)
    if (!Number.isNaN(t)) out = new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z")
  }
  return out !== undefined && dateOrTimestamp.safeParse(out).success ? out : undefined
}

function languageOf(value: string | undefined): string | undefined {
  const m = /^([a-z]{2,3})(?:[-_][a-z0-9]+)*$/i.exec((value ?? "").trim())
  return m ? m[1]!.toLowerCase() : undefined
}

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v])

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v)

interface JsonLd {
  objects: Json[]
  /** Objects by `@id`, ids resolved against the page so `#x` and `https://site/a#x` meet. */
  byId: Map<string, Json>
  normId: (id: string) => string
}

function readJsonLd(root: HtmlElement, normId: (id: string) => string): JsonLd {
  const objects: Json[] = []
  const byId = new Map<string, Json>()
  let count = 0
  const visit = (v: unknown, depth: number): void => {
    if (depth > 10 || count > 5000 || !v || typeof v !== "object") return
    if (Array.isArray(v)) return void v.forEach((x) => visit(x, depth + 1))
    const o = v as Json
    count++
    objects.push(o)
    const id = o["@id"]
    if (typeof id === "string" && Object.keys(o).length > 1) {
      const key = normId(id)
      const prev = byId.get(key)
      if (!prev || Object.keys(prev).length < Object.keys(o).length) byId.set(key, o)
    }
    for (const value of Object.values(o)) visit(value, depth + 1)
  }
  for (const el of walk(root)) {
    if (el.tag !== "script" || !/ld\+json/i.test(el.attrs.type ?? "")) continue
    try {
      visit(JSON.parse(rawTextOf(el).trim()), 0)
    } catch {
      // A broken block is ignored.
    }
  }
  return { objects, byId, normId }
}

const ARTICLE_TYPE = /(?:^|[:/])(?:News|Blog|Scholarly|Tech|Social|Live)?(?:Article|Posting|Report)$/

function hasArticleType(o: Json): boolean {
  return asArray(o["@type"] as string | string[] | undefined).some((t) => typeof t === "string" && ARTICLE_TYPE.test(t))
}

/** A reference (`{ "@id": ... }` alone) becomes the object it points to, when the document defines it. */
function deref(ld: JsonLd, v: unknown): unknown {
  if (isObject(v)) {
    const keys = Object.keys(v)
    if (keys.length === 1 && keys[0] === "@id" && typeof v["@id"] === "string") return ld.byId.get(ld.normId(v["@id"])) ?? v
  }
  return v
}

function nameOf(v: unknown): string | undefined {
  if (typeof v === "string") return v
  if (isObject(v) && typeof v.name === "string") return v.name
  return undefined
}

function cleanName(raw: string | undefined, fromByline: boolean): string | undefined {
  if (!raw) return undefined
  let s = collapse(raw)
    .replace(/^(?:\p{L}+\.?\s+\d{1,2},?\s+\d{4}|\d{4}-\d{2}-\d{2}|\d{1,2}\s+\p{L}+\s+\d{4})\s*[·•|–—,-]?\s*/u, "")
    .replace(/^(?:written\s+by|posted\s+by|published\s+by|by|par|von|por)\s*[:\s]\s*/i, "")
  s = s.split(/\s+[|•·–—]\s+|\s+-\s+/)[0]!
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

const isByline = (el: HtmlElement): boolean =>
  /(?:^|[\s_-])(?:byline|author|author-name|authorname|writer)(?:$|[\s_-])/i.test(idClass(el)) && !/(?:bio|box|list|avatar|image|photo)/i.test(idClass(el))

/** Text of the live (not noise) regions of a subtree. */
function visibleText(node: HtmlNode): string {
  if (node.type === "text") return node.value
  if (node.dead || node.tag === "script" || node.tag === "style") return " "
  return node.children.map(visibleText).join("")
}

/** A script is eligible when no ancestor other than `head` is noise (hidden, furniture, a modal...). */
function liveScript(el: HtmlElement): boolean {
  for (let p = el.parent; p; p = p.parent) {
    if (p.tag === "head" || p.tag === "html" || p.tag === "#root") continue
    if (isNoise(p) || skipSubtree(p)) return false
  }
  return true
}

function inFurniture(el: HtmlElement): boolean {
  for (let p: HtmlElement | undefined = el; p; p = p.parent) {
    if (p.tag === "footer" || p.tag === "nav" || p.tag === "aside") return true
    if (p !== el && /(?:^|[\s_-])(?:comments?|sidebar|related|disqus)(?:$|[\s_-])/i.test(idClass(p))) return true
  }
  return false
}

const CHALLENGE_TITLE = /just a moment|attention required|are you a (?:robot|human)|verify you are (?:a )?human|checking your browser|security check|access denied/i
const CHALLENGE_TEXT = /verify you are (?:a )?human|checking your browser|enable javascript and cookies|complete the (?:security )?check|unusual traffic|are you a robot|prove you(?:'|’)re (?:not a robot|human)/i
const CHALLENGE_WIDGET = /(?:^|[\s_-])(?:cf-turnstile|g-recaptcha|h-captcha|hcaptcha|captcha-container|challenge-form|cf-challenge)(?:$|[\s_-])/i
const CHALLENGE_SCRIPT = /recaptcha|hcaptcha|turnstile|challenge-platform|captcha-delivery/i

export function extractArticle(html: string, pageUrl: string, options: ExtractOptions = {}): ArticleExtraction {
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS
  const maxLinks = options.maxLinks ?? DEFAULT_MAX_LINKS
  const notes: string[] = []
  if (options.inputTruncated) notes.push("input_truncated")
  const { root, capped, tooComplex } = parseHtml(html, {
    maxNodes: options.maxNodes ?? DEFAULT_MAX_NODES,
    maxOps: options.maxParseOps ?? DEFAULT_MAX_PARSE_OPS,
    skip: skipSubtree,
  })
  if (tooComplex) {
    notes.push("too_complex")
    const cu = canonicalUrl(pageUrl)
    return { extraction: "empty", text: "", textTruncated: false, wordCount: 0, canonicalUrl: cu, site: hostKey(safeHost(pageUrl)), outboundLinks: [], hasMedia: false, challenge: false, notes }
  }
  if (capped) notes.push("node_cap")

  // Mark noise once, top down, so every later pass is linear.
  for (const el of walk(root)) el.dead = (el.parent?.dead ?? false) || isNoise(el)

  const meta = new Map<string, string>()
  const links: Array<{ rel: string; href: string }> = []
  let docLang: string | undefined
  let titleTag: string | undefined
  let baseHref: string | undefined
  let body: HtmlElement | undefined
  let widget = false
  let scriptMarker = false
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
        if (!el.dead) h1s.push(collapse(textOf(el)))
        break
      case "script":
        // Only a script of the head or of a live region counts; one inside hidden or furniture markup does not.
        if (CHALLENGE_SCRIPT.test(el.attrs.src ?? "") && liveScript(el)) scriptMarker = true
        break
      case "time":
        if (el.attrs.datetime && !inFurniture(el)) times.push({ value: el.attrs.datetime, inArticle: hasAncestor(el, ["article", "main"]) })
        break
    }
    // A captcha widget counts only outside forms, comments and other page furniture.
    if (!el.dead && (CHALLENGE_WIDGET.test(idClass(el)) || "data-sitekey" in el.attrs)) widget = true
    if (el.tag === "a" && /(?:^|\s)author(?:\s|$)/i.test(el.attrs.rel ?? "")) authorLinks.push({ name: collapse(textOf(el)), href: el.attrs.href })
    if (el.attrs.itemprop?.toLowerCase() === "author" && el.tag !== "meta" && el.tag !== "link") {
      const named = [...walk(el)].find((c) => c.attrs.itemprop?.toLowerCase() === "name")
      itempropAuthors.push(collapse(labelText(named ?? el)))
    } else if (el.tag !== "html" && el.tag !== "body" && isByline(el) && !inFurniture(el)) {
      bylines.push(collapse(labelText(el)))
    }
  }

  let base = pageUrl
  if (baseHref) {
    // A huge <base> would be copied into every resolved link: it is ignored past the URL cap.
    if (baseHref.length > MAX_URL_LENGTH) notes.push("base_ignored")
    else {
      try {
        const candidate = new URL(baseHref, pageUrl).href
        if (candidate.length > MAX_URL_LENGTH) notes.push("base_ignored")
        else base = candidate
      } catch {
        base = pageUrl
      }
    }
  }
  let tooLong = false
  const resolve = (href: string): string | undefined => {
    if (href.length > MAX_URL_LENGTH) {
      tooLong = true
      return undefined
    }
    try {
      const abs = new URL(href.trim(), base).href
      if (abs.length > MAX_URL_LENGTH) {
        tooLong = true
        return undefined
      }
      return abs
    } catch {
      return undefined
    }
  }

  // Canonical URL: the declared one only when it is on the page's own host
  // (www ignored) or on a host the caller listed.
  const pageCanonical = canonicalUrl(pageUrl)
  const aliases = new Set((options.canonicalAliases ?? []).map(hostKey))
  const declared = links.find((l) => l.rel.split(/\s+/).includes("canonical"))
  let canonical = pageCanonical
  if (declared) {
    const abs = resolve(declared.href)
    if (abs && /^https?:/i.test(abs)) {
      const host = hostKey(safeHost(abs))
      if (host === hostKey(safeHost(pageUrl)) || aliases.has(host)) canonical = canonicalUrl(abs)
    }
  }
  const isThisPage = (u: unknown): boolean => {
    if (typeof u !== "string" || u.length > MAX_URL_LENGTH) return false
    try {
      const c = canonicalUrl(new URL(u, base).href)
      return c === pageCanonical || c === canonical
    } catch {
      return false
    }
  }

  // The article block of the page's structured data.
  const normId = (id: string): string => {
    try {
      return new URL(id, base).href
    } catch {
      return id
    }
  }
  const ld = readJsonLd(root, normId)
  const typed = ld.objects.filter(hasArticleType)
  const refsOf = (o: Json): unknown[] => {
    const page = deref(ld, o.mainEntityOfPage)
    return [o.url, o["@id"], typeof page === "string" ? page : isObject(page) ? [page.url, page["@id"]] : []].flat()
  }
  const asArticle = (v: unknown): Json | undefined => {
    const d = deref(ld, v)
    return isObject(d) && hasArticleType(d) ? d : undefined
  }
  // A page object for this very URL that names its main entity decides first.
  const holders = ld.objects.filter((o) => o.mainEntity !== undefined && [o.url, o["@id"]].some(isThisPage))
  const isPage = (o: Json) => asArray(o["@type"] as string | string[] | undefined).some((t) => typeof t === "string" && /(?:^|[:/])\w*Page$/.test(t))
  // A web page node decides before any other object that happens to name a main entity.
  const explicit = [...holders.filter(isPage), ...holders.filter((o) => !isPage(o))].flatMap((o) => asArray(o.mainEntity as unknown).map(asArticle)).find((a) => a !== undefined)
  const viaMainEntity = ld.objects.flatMap((o) => ["mainEntity", "mainEntityOfPage"].flatMap((k) => asArray(o[k] as unknown).map(asArticle))).filter((v): v is Json => v !== undefined)
  const article = explicit ?? typed.find((o) => refsOf(o).some(isThisPage)) ?? viaMainEntity[0] ?? typed[0]

  const site = collapse(meta.get("og:site_name") ?? "") || hostKey(safeHost(pageUrl))

  // Title: prefer og:title, then the JSON-LD headline, then the first h1, and
  // only fall back to the live <title> (which some browser hosts decorate with
  // a prefix) as a last resort.
  let title = collapse(meta.get("og:title") ?? "") || undefined
  if (!title) title = nameOf(article?.headline) || undefined
  if (!title) title = h1s.find(Boolean) || undefined
  if (!title && titleTag) {
    title = titleTag
    for (const sep of [" | ", " - ", " – ", " — ", " · ", " :: "]) {
      const at = title.lastIndexOf(sep)
      if (at > 0 && collapse(title.slice(at + sep.length)).toLowerCase() === site.toLowerCase()) {
        title = title.slice(0, at).trim()
        break
      }
    }
  }

  const lang = languageOf(docLang) ?? languageOf(meta.get("og:locale")) ?? languageOf(meta.get("content-language")) ?? languageOf(meta.get("language"))

  const bodyEl = body ?? root

  // Verification pages, judged on the live regions of the page before anything is rendered:
  // a marker plus almost no real content. Footers and other furniture do not count.
  const visible = collapse(visibleText(bodyEl))
  const challenge =
    visible.length < 2000 &&
    ((titleTag !== undefined && CHALLENGE_TITLE.test(titleTag)) || CHALLENGE_TEXT.test(visible.slice(0, 1500)) || widget || (scriptMarker && visible.length < 200))
  if (challenge) {
    return { extraction: "blocked", ...(title ? { title } : {}), text: "", textTruncated: false, wordCount: 0, canonicalUrl: canonical, site, outboundLinks: [], hasMedia: false, challenge: true, notes }
  }

  // Main text.
  const metrics = measure(bodyEl)
  const main = pickMain(bodyEl, metrics)
  const titleKey = title?.toLowerCase()
  const linkOf = (href: string): string | undefined => {
    const abs = resolve(href)
    if (!abs || !/^https?:/i.test(abs)) return undefined
    // A link back to this page (an anchor included) is not an outbound link.
    const c = canonicalUrl(abs)
    return c === pageCanonical || c === canonical ? undefined : c
  }
  const rendered = renderBlocks(main, metrics, titleKey, linkOf, maxChars, maxLinks)
  const { blocks, hasMedia } = rendered

  // Cap the text on a paragraph boundary when possible.
  let text = ""
  let kept = 0
  let truncated = rendered.full || capped || options.inputTruncated === true
  for (const b of blocks) {
    const next = kept === 0 ? b.text : `${text}\n\n${b.text}`
    if (next.length > maxChars) {
      truncated = true
      if (kept === 0) {
        const cut = b.text.slice(0, maxChars)
        const space = cut.lastIndexOf(" ")
        text = (space > maxChars * 0.8 ? cut.slice(0, space) : cut).trimEnd()
        kept = 1
      }
      break
    }
    text = next
    kept++
  }
  if (rendered.full) notes.push("text_cap")
  // Only the links of the text that was kept.
  const seen = new Set<string>()
  const outbound: string[] = []
  let linkCapped = rendered.linkCapped
  let linkBytes = 0
  let bytesCapped = false
  const maxLinkBytes = options.maxLinkBytes ?? DEFAULT_MAX_LINK_BYTES
  for (const b of blocks.slice(0, kept)) {
    for (const l of b.links) {
      if (seen.has(l)) continue
      if (linkBytes + l.length > maxLinkBytes) {
        bytesCapped = true
        continue
      }
      // The distinct-URL budget is charged here, on retained blocks only.
      if (seen.size >= maxLinks) {
        linkCapped = true
        continue
      }
      seen.add(l)
      linkBytes += l.length
      outbound.push(l)
    }
  }
  if (linkCapped) notes.push("link_cap")
  if (bytesCapped) notes.push("link_bytes_cap")
  if (tooLong) notes.push("url_too_long")

  // Author.
  const chosen = asArray(article?.author as unknown).map((a) => deref(ld, a))
  const ldAuthor = chosen.map((a) => ({ name: cleanName(nameOf(a), false), url: isObject(a) && typeof a.url === "string" ? a.url : undefined })).find((a) => a.name)
  let author: string | undefined = ldAuthor?.name
  for (const cand of [
    cleanName(meta.get("author"), false),
    cleanName(meta.get("article:author"), false),
    cleanName(meta.get("parsely-author"), false),
    cleanName(meta.get("dc.creator"), false),
    cleanName(meta.get("citation_author"), false),
  ]) {
    if (author) break
    author = cand
  }
  const pick = (names: string[]): string | undefined => names.map((n) => cleanName(n, true)).find((n) => n !== undefined)
  author ??= pick(authorLinks.map((a) => a.name ?? ""))
  author ??= pick([...itempropAuthors, ...bylines])
  if (!author) {
    for (const b of blocks.slice(0, 3)) {
      const m = /^(?:by|par|von)\s+(\p{Lu}[\p{L}'’.-]*(?:\s+\p{Lu}[\p{L}'’.-]*){0,3})/u.exec(b.text)
      if (m) {
        author = cleanName(m[1], true)
        if (author) break
      }
    }
  }
  // A profile link is attached only when it belongs to the chosen author.
  let authorUrl: string | undefined
  if (author) {
    const same = (a: string | undefined) => (a ? cleanName(a, true)?.toLowerCase() === author!.toLowerCase() : false)
    const profile = (ldAuthor?.name === author ? ldAuthor.url : undefined) ?? authorLinks.find((a) => a.href && same(a.name))?.href
    const abs = profile ? resolve(profile) : undefined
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
  // Editorial evidence: enough text outside links, and a text that is not mostly links.
  const linkChars = blocks.reduce((n, b) => n + b.linkChars, 0)
  const textChars = blocks.reduce((n, b) => n + b.text.length, 0)
  const editorial = textChars - linkChars >= 80 && linkChars / Math.max(textChars, 1) <= 0.5
  const extraction: ExtractionStatus = wordCount < MIN_WORDS || !editorial ? "empty" : "ok"
  return {
    extraction,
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
    challenge,
    notes,
  }
}

/** Index of the `>` that ends a tag starting at `from`, skipping quoted attribute values. */
function tagEnd(text: string, from: number): number {
  let quote = ""
  for (let i = from; i < text.length; i++) {
    const c = text[i]!
    if (quote) {
      if (c === quote) quote = ""
    } else if (c === '"' || c === "'") quote = c
    else if (c === ">") return i
  }
  return -1
}

const PRESCAN_BYTES = 8192

/**
 * The label of an encoding the decoder knows, or undefined. A `<meta>` that
 * says UTF-16 is read as UTF-8 and `x-user-defined` as windows-1252 (the HTML
 * label remapping), because the page was evidently not served as UTF-16.
 */
function supportedLabel(label: string | undefined, fromMeta = true): string | undefined {
  const l = label?.trim().toLowerCase()
  if (!l) return undefined
  if (fromMeta && l === "x-user-defined") return "windows-1252"
  try {
    const name = new TextDecoder(l).encoding
    return fromMeta && (name === "utf-16le" || name === "utf-16be") ? "utf-8" : l
  } catch {
    return undefined
  }
}

/**
 * Charset named by a `<meta>` among the first bytes, following the HTML
 * prescan: comments are skipped, other tags are skipped whole (their
 * attributes included), and the text of `script`, `style`, `title` and
 * `textarea` is skipped, so a decoy in any of them is ignored.
 */
function sniffCharset(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, PRESCAN_BYTES))
  let i = 0
  while (i < head.length) {
    const lt = head.indexOf("<", i)
    if (lt === -1) return undefined
    i = lt
    if (head.startsWith("<!-->", i)) {
      i += 5
      continue
    }
    if (head.startsWith("<!--->", i)) {
      i += 6
      continue
    }
    if (head.startsWith("<!--", i)) {
      const end = head.indexOf("-->", i + 2)
      if (end === -1) return undefined
      i = end + 3
      continue
    }
    const m = /^<(\/?)([a-zA-Z][^\s/>]*)/.exec(head.slice(i, i + 40))
    if (!m) {
      // `<!doctype>`, `</ ...>`, `<?...>`: skip to the next `>`.
      if (/^<[!/?]/.test(head.slice(i, i + 2))) {
        const end = head.indexOf(">", i)
        if (end === -1) return undefined
        i = end + 1
      } else i += 1
      continue
    }
    const end = tagEnd(head, i + 1)
    if (end === -1) return undefined
    const name = m[2]!.toLowerCase()
    if (!m[1] && name === "meta") {
      const attrs = new Map<string, string>()
      for (const a of head.slice(i + 1 + m[0].length - 1, end).matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
        if (!attrs.has(a[1]!.toLowerCase())) attrs.set(a[1]!.toLowerCase(), a[2] ?? a[3] ?? a[4] ?? "")
      }
      // A declaration naming an encoding the decoder does not know is skipped and the scan goes on.
      const direct = supportedLabel(attrs.get("charset"))
      if (direct) return direct
      if (attrs.get("http-equiv")?.toLowerCase() === "content-type") {
        const found = supportedLabel(/charset\s*=\s*["']?([\w:.-]+)/i.exec(attrs.get("content") ?? "")?.[1])
        if (found) return found
      }
    }
    i = end + 1
    if (!m[1] && (name === "script" || name === "style" || name === "title" || name === "textarea")) {
      // The closing tag needs a real boundary after its name (`</scriptx>` closes nothing).
      const closer = new RegExp(`</${name}[\\s/>]`, "ig")
      closer.lastIndex = i
      const close = closer.exec(head)
      if (!close) return undefined
      i = close.index
    }
  }
  return undefined
}

/** The charset a stored page is decoded with: BOM, then the response header, then a `<meta>` of the first bytes, then UTF-8. */
export function charsetOf(bytes: Uint8Array, contentType?: string): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return "utf-8"
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le"
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be"
  const header = supportedLabel(contentType ? /charset\s*=\s*["']?([\w:.-]+)/i.exec(contentType)?.[1] : undefined, false)
  return header ?? sniffCharset(bytes) ?? "utf-8"
}

export function decodeHtml(bytes: Uint8Array, contentType?: string): string {
  return new TextDecoder(charsetOf(bytes, contentType)).decode(bytes)
}
