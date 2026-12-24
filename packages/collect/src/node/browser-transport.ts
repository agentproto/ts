/**
 * Browser transport over an MCP client.
 *
 * It drives an already-connected browser through a tool profile (the names of
 * the tools and the shape of their arguments and results), optionally behind a
 * proxy tool that takes `{ alias, toolName, args }`.
 *
 * Rules, all enforced here:
 * - read-only: there is no click, type or form operation, and `fetchInPage`
 *   only sends GET or HEAD. Connectors must never open a compose or publish
 *   field;
 * - one new background tab per `open`, closed by `close` (or `closeAll`);
 *   a tab this transport did not open is never touched;
 * - slow, irregular pace between page actions, and a cap on pages per run;
 * - a verification or challenge page raises a `challenge` error, which the
 *   engine turns into a hard stop of the connector. It is never bypassed.
 */

import {
  type BrowserPage,
  type BrowserScrollOptions,
  type BrowserTransport,
  type BrowserWaitOptions,
  type HttpRequest,
  type HttpResponse,
  TransportError,
} from "../transport"
import { type McpClient, McpError, type McpToolResult } from "./mcp-client"

// ---------------------------------------------------------------- profiles

/** Tool names a profile uses. Each is configurable. */
export interface BrowserToolNames {
  /** Opens a new background tab. Required: the transport never reuses a tab it did not open. */
  newTab: string
  navigate: string
  evaluate: string
  closeTab: string
  /** Makes a tab the current one, for browsers where tools act on the selected tab. */
  selectTab?: string
  /** Lists the tabs with their URLs. Used to find tabs this transport opened and could not track (a create that timed out), and to check the selected page. */
  listTabs?: string
}

/** A tab as a listing shows it. */
export interface ListedTab {
  id: string
  url: string
  selected?: boolean
}

export interface BrowserToolProfile {
  name: string
  tools: BrowserToolNames
  /** How `evaluate` receives code: an `expression` to run, or a `function` to call. */
  script: "expression" | "function"
  /**
   * `explicit`: every call names its tab. `selected`: calls act on the browser's
   * selected page, so the transport selects its own page and checks, before each
   * call, that the selected page is still the one it opened. That profile needs
   * a browser session no other client drives.
   */
  addressing: "explicit" | "selected"
  /** Arguments of each tool. `instance` is the fixed browser instance, when one is set. */
  args: {
    /** `url` is a unique marker URL (`data:text/html,collect-...`) the transport can find the tab by. */
    newTab(url: string, instance?: string): Record<string, unknown>
    navigate(tab: string, url: string, instance?: string): Record<string, unknown>
    evaluate(tab: string, code: string, instance?: string): Record<string, unknown>
    closeTab(tab: string, instance?: string): Record<string, unknown>
    selectTab?(tab: string, instance?: string): Record<string, unknown>
    listTabs?(instance?: string): Record<string, unknown>
  }
  /** The tab id a `newTab` result carries. */
  tabId(result: McpToolResult): string | undefined
  /** The tabs a `listTabs` result carries. */
  tabs?(result: McpToolResult): ListedTab[]
  /** The JSON value an `evaluate` result carries. Throws a `TransportError` on a truncated or unreadable result. */
  value(result: McpToolResult): unknown
  /**
   * The server is supposed to route each call to the page the call names, but
   * can be started with routing off (it then acts on the selected page). When
   * set, the transport checks right after a create that a script run on the page
   * it addressed really ran there, and fails closed otherwise.
   */
  verifyRouting?: boolean
}

function textOf(result: McpToolResult): string {
  return (result.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("\n")
}

function tryJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

function truncatedError(reason: unknown): TransportError {
  const why = typeof reason === "string" && reason ? reason : "no reason given"
  return new TransportError("empty", `the page returned a truncated result (${why}); it is not used`)
}

/** `{ value, truncated }` carried as JSON text in `content[0].text`. */
function unwrapValueJson(result: McpToolResult): unknown {
  const text = textOf(result)
  const parsed = text ? tryJson(text) : ({ ok: false } as const)
  const body = parsed.ok ? parsed.value : isRecord(result.structuredContent) ? result.structuredContent : undefined
  if (!isRecord(body) || !("value" in body || "truncated" in body)) {
    throw new TransportError("empty", "the page returned an unreadable result")
  }
  if (body.truncated === true) throw truncatedError(body.reason ?? body.truncatedReason ?? body.message)
  return body.value
}

/** A fenced JSON block in text, or the whole text when it is JSON. */
function unwrapFenced(result: McpToolResult): unknown {
  const text = textOf(result)
  const fence = /```json\s*([\s\S]*?)```/i.exec(text)
  const parsed = tryJson(fence ? fence[1]!.trim() : text.trim())
  if (!parsed.ok) throw new TransportError("empty", "the page returned an unreadable result")
  return parsed.value
}

function idFrom(v: unknown): string | undefined {
  if (typeof v === "string" && v) return v
  if (typeof v === "number" && Number.isFinite(v)) return String(v)
  return undefined
}

function tabIdFromJson(result: McpToolResult): string | undefined {
  const text = textOf(result)
  const parsed = text ? tryJson(text) : ({ ok: false } as const)
  const candidates: unknown[] = []
  if (parsed.ok) candidates.push(parsed.value)
  if (result.structuredContent !== undefined) candidates.push(result.structuredContent)
  for (const c of candidates) {
    if (!isRecord(c)) continue
    const inner = isRecord(c.value) ? c.value : isRecord(c.tab) ? c.tab : undefined
    for (const src of [c, inner]) {
      if (!src) continue
      const id = idFrom(src.tabId) ?? idFrom(src.id) ?? idFrom(src.targetId)
      if (id) return id
    }
  }
  const m = /tab[ _-]?id\W{0,4}([\w-]+)/i.exec(text)
  return m?.[1]
}

function listFromJson(result: McpToolResult): ListedTab[] {
  const text = textOf(result)
  const parsed = text ? tryJson(text) : ({ ok: false } as const)
  let body: unknown = parsed.ok ? parsed.value : result.structuredContent
  if (isRecord(body) && "value" in body) body = body.value
  if (isRecord(body) && Array.isArray(body.tabs)) body = body.tabs
  if (!Array.isArray(body)) return []
  const out: ListedTab[] = []
  for (const t of body) {
    if (!isRecord(t)) continue
    const id = idFrom(t.tabId) ?? idFrom(t.id) ?? idFrom(t.targetId)
    if (id && typeof t.url === "string") out.push({ id, url: t.url, ...(t.active === true || t.selected === true ? { selected: true } : {}) })
  }
  return out
}

/**
 * `tab-tools`: `browser_new_tab`, `browser_navigate`,
 * `browser_evaluate { expression, tabId, instance }`, `browser_close_tab`, and
 * `browser_list_owned_tabs` (optional: used to find tabs left by a create that
 * timed out). The evaluate result is JSON text `{ value, truncated }` in
 * `content[0].text`. Every call names its tab.
 */
export const TAB_TOOLS_PROFILE: BrowserToolProfile = {
  name: "tab-tools",
  tools: { newTab: "browser_new_tab", navigate: "browser_navigate", evaluate: "browser_evaluate", closeTab: "browser_close_tab", listTabs: "browser_list_owned_tabs" },
  script: "expression",
  addressing: "explicit",
  args: {
    newTab: (url, instance) => ({ url, focus: false, ...(instance ? { instance } : {}) }),
    navigate: (tabId, url, instance) => ({ url, tabId, ...(instance ? { instance } : {}) }),
    evaluate: (tabId, expression, instance) => ({ expression, tabId, ...(instance ? { instance } : {}) }),
    closeTab: (tabId, instance) => ({ tabId, ...(instance ? { instance } : {}) }),
    listTabs: (instance) => (instance ? { instance } : {}),
  },
  tabId: tabIdFromJson,
  tabs: listFromJson,
  value: unwrapValueJson,
}

/** What follows `<id>: ` in a page listing, without its trailing labels: `<title> (<url>)` or just `<url>`. */
function urlOfListing(rest: string): string {
  let text = rest.trim()
  // Labels the server appends after the page: [selected], isolatedContext=..., webauthn=...
  for (;;) {
    const next = text.replace(/\s+(\[selected\]|isolatedContext=\S+|webauthn=\S+)$/, "")
    if (next === text) break
    text = next
  }
  if (text.endsWith(")")) {
    const at = text.lastIndexOf(" (")
    const url = at >= 0 ? text.slice(at + 2, -1) : ""
    if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url
  }
  return text
}

/** Pages of a `list_pages`, `select_page`, `close_page` or `new_page` result: structured content when there is, else the printed lines (`<id>: <title> (<url>) [selected]`). */
function listFromPages(result: McpToolResult): ListedTab[] {
  const structured = isRecord(result.structuredContent) ? result.structuredContent.pages : undefined
  if (Array.isArray(structured)) {
    const out: ListedTab[] = []
    for (const p of structured) {
      if (!isRecord(p)) continue
      const id = idFrom(p.id)
      if (id && typeof p.url === "string") out.push({ id, url: p.url, ...(p.selected === true ? { selected: true } : {}) })
    }
    if (out.length) return out
  }
  const out: ListedTab[] = []
  for (const line of textOf(result).split(/\r?\n/)) {
    const m = /^\s*(\d+):\s+(.*)$/.exec(line)
    if (m) out.push({ id: m[1]!, url: urlOfListing(m[2]!), ...(/\[selected\](?:\s+\S+=\S+)*\s*$/.test(m[2]!) ? { selected: true } : {}) })
  }
  return out
}

/**
 * `chrome-devtools` (chrome-devtools-mcp v1.14 and later): every page tool takes
 * the page's stable numeric `pageId` (`select_page`, `close_page`,
 * `navigate_page`, `evaluate_script`), the ids come from `list_pages` and are
 * never reused, so ownership is by id. `new_page` is created on a marker URL
 * and its id is the listed page carrying that exact URL. The transport never
 * changes the browser's selection. If the server runs with page-id routing off
 * it would act on the selected page: the transport checks right after a create
 * that its script ran on the page it addressed, and fails closed otherwise.
 */
export const CHROME_DEVTOOLS_PROFILE: BrowserToolProfile = {
  name: "chrome-devtools",
  tools: { newTab: "new_page", navigate: "navigate_page", evaluate: "evaluate_script", closeTab: "close_page", listTabs: "list_pages" },
  script: "function",
  addressing: "explicit",
  verifyRouting: true,
  args: {
    newTab: (url) => ({ url, background: true }),
    navigate: (tab, url) => ({ pageId: Number(tab), type: "url", url }),
    evaluate: (tab, code) => ({ pageId: Number(tab), function: code }),
    closeTab: (tab) => ({ pageId: Number(tab) }),
    listTabs: () => ({}),
  },
  // The new page is the listed one that carries the marker; the transport looks it up by exact URL.
  tabId: () => undefined,
  tabs: listFromPages,
  value: unwrapFenced,
}

/**
 * `chrome-devtools-index`: the older chrome-devtools-mcp tools, which name pages
 * by index (`pageIdx`) and act on the selected page. Index mode is only a
 * fallback, for servers that return no page id, and it works in exclusive mode:
 * a browser session no other client drives. The transport selects its own page,
 * and before each call lists the pages and checks, by continuity, that the
 * selected page is still its own; it fails closed (typed `blocked`, nothing
 * done) when it cannot re-establish ownership.
 */
export const CHROME_DEVTOOLS_INDEX_PROFILE: BrowserToolProfile = {
  name: "chrome-devtools-index",
  tools: { newTab: "new_page", navigate: "navigate_page", evaluate: "evaluate_script", closeTab: "close_page", selectTab: "select_page", listTabs: "list_pages" },
  script: "function",
  addressing: "selected",
  args: {
    newTab: (url) => ({ url, background: true }),
    navigate: (_tab, url) => ({ type: "url", url }),
    evaluate: (_tab, code) => ({ function: code }),
    closeTab: (tab) => ({ pageIdx: Number(tab) }),
    selectTab: (tab) => ({ pageIdx: Number(tab), bringToFront: false }),
    listTabs: () => ({}),
  },
  tabId() {
    return undefined
  },
  tabs: listFromPages,
  value: unwrapFenced,
}

export function browserProfile(name: string): BrowserToolProfile {
  if (name === "tab-tools") return TAB_TOOLS_PROFILE
  if (name === "chrome-devtools") return CHROME_DEVTOOLS_PROFILE
  if (name === "chrome-devtools-index") return CHROME_DEVTOOLS_INDEX_PROFILE
  throw new Error(`unknown browser profile "${name}" (use chrome-devtools, chrome-devtools-index or tab-tools)`)
}

/** Every call goes through one tool taking `{ alias, toolName, args }`. */
export interface BrowserProxy {
  tool: string
  alias: string
}

/**
 * Tool names a profile needs, as the browser names them: the four basic tools,
 * the select tool when the profile has one, and the list tool when the profile
 * must check the selected page.
 */
export function requiredTools(profile: BrowserToolProfile, overrides: Partial<BrowserToolNames> = {}): string[] {
  const t = { ...profile.tools, ...overrides }
  const names = [t.newTab, t.navigate, t.evaluate, t.closeTab]
  if (t.selectTab) names.push(t.selectTab)
  if ((profile.addressing === "selected" || profile.verifyRouting) && t.listTabs) names.push(t.listTabs)
  return names
}

// ----------------------------------------------------- page-side scripts

/**
 * Function body run in the page after a navigation or a page transition.
 * Returns `{ challenge, marker?, url }`. Markers are generic signs of a bot-check
 * interstitial:
 * - elements: a challenge form or running-check container; and, on a short
 *   page only (under 3 000 characters of text), a turnstile, captcha or
 *   bot-check iframe or widget, since a normal article can carry a captcha
 *   badge;
 * - a short page (under 3 000 characters of text) whose text asks to verify
 *   the visitor is human, says the browser is being checked, or denies access;
 * - a title such as "Just a moment..." or "Attention Required".
 * Long pages are never judged on text alone, so an article that talks about
 * captchas is not a challenge.
 */
export const CHALLENGE_SCRIPT = `
const __check = () => {
const body = document.body ? String(document.body.innerText || "") : "";
// Containers only a verification page has.
const strong = ["#challenge-form", "#cf-challenge-running", "#challenge-running", "#px-captcha", "#sec-if-cpt-container", "#captcha-form", 'form[action*="captcha" i]'];
// Widgets a normal page can carry too (a reCAPTCHA badge, a turnstile on a sign-up form): they only count on a short page.
const widgets = [".cf-turnstile", 'iframe[src*="challenges.cloudflare.com"]', 'iframe[src*="hcaptcha.com"]', 'iframe[src*="recaptcha"]', ".g-recaptcha", ".h-captcha"];
for (const s of body.length < 3000 ? strong.concat(widgets) : strong) {
  let el = null;
  try { el = document.querySelector(s); } catch (e) {}
  if (el) return { challenge: true, marker: s };
}
const title = String(document.title || "").toLowerCase();
for (const t of ["just a moment", "attention required", "access denied", "are you a robot", "security check", "verify you are human"]) {
  if (title.includes(t)) return { challenge: true, marker: "title: " + t };
}
if (body.length < 3000) {
  const text = body.toLowerCase();
  for (const t of ["verify you are human", "verifying you are human", "checking your browser", "checking if the site connection is secure", "unusual traffic from your computer", "are you a robot", "press & hold", "please enable javascript and cookies to continue", "complete the security check", "captcha"]) {
    if (text.includes(t)) return { challenge: true, marker: "text: " + t };
  }
}
return { challenge: false };
};
const __r = __check();
__r.url = String(location.href);
return __r;
`

/** Markup only a verification page has. */
const HTML_STRONG_MARKERS = ["px-captcha", "cf-challenge-running", "sec-if-cpt-container"]
/** Widgets a normal page can carry (a captcha badge, a sign-up form): they count on a refusal status or on a page with little text. */
const HTML_WIDGET_MARKERS = ["cf-turnstile", "challenges.cloudflare.com", "g-recaptcha", "h-captcha", "recaptcha/", "hcaptcha.com"]
const REFUSAL_STATUSES = new Set([403, 429, 503])
const TEXT_CHALLENGE_MARKERS = [
  "verify you are human",
  "verifying you are human",
  "checking your browser",
  "just a moment...",
  "unusual traffic from your computer",
  "are you a robot",
  "please enable javascript and cookies to continue",
  "complete the security check",
  "captcha",
]

/** Same markers as `CHALLENGE_SCRIPT`, applied to a fetched response body. Returns the marker, or undefined. */
export function detectChallengeInBody(status: number, contentType: string | undefined, body: string): string | undefined {
  const html = /html/i.test(contentType ?? "") || /^\s*<(!doctype|html)/i.test(body)
  if (!html && status >= 200 && status < 300) return undefined
  const lower = body.toLowerCase()
  if (html) {
    for (const m of HTML_STRONG_MARKERS) if (lower.includes(m)) return m
    // The text a reader would see, roughly: a long article that embeds a captcha is content.
    const visible = lower.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    if (REFUSAL_STATUSES.has(status) || visible.length < 3000) for (const m of HTML_WIDGET_MARKERS) if (lower.includes(m)) return m
  }
  if (body.length < 4000) for (const m of TEXT_CHALLENGE_MARKERS) if (lower.includes(m)) return m
  return undefined
}

interface InPageFetchResult {
  ok: boolean
  status?: number
  url?: string
  headers?: Record<string, string>
  body?: string
  /** Start of a body that was too large to return, kept so a challenge in it can still be seen. */
  head?: string
  tooLarge?: boolean
  error?: string
}

function fetchScript(url: string, method: string, headers: Record<string, string>, maxChars: number): string {
  return `
const url = ${JSON.stringify(url)};
try {
  const r = await fetch(url, { method: ${JSON.stringify(method)}, headers: ${JSON.stringify(headers)}, credentials: "include", redirect: "follow", mode: "same-origin", cache: "no-store" });
  const headers = {};
  r.headers.forEach((v, k) => { headers[k] = v; });
  // A demanded verification is reported from the headers alone: the body is not read.
  const flagged = /challenge/i.test(headers["cf-mitigated"] || "") || /^(captcha|challenge)$/i.test(headers["x-amzn-waf-action"] || "");
  if (flagged || ${JSON.stringify(method)} === "HEAD") {
    if (r.body) { try { await r.body.cancel(); } catch (e) {} }
    return { ok: true, status: r.status, url: r.url, headers, body: "", tooLarge: false };
  }
  if (!r.body) {
    const whole = await r.text();
    const big = whole.length > ${maxChars};
    return { ok: true, status: r.status, url: r.url, headers, body: big ? "" : whole, head: big ? whole.slice(0, 4000) : undefined, tooLarge: big };
  }
  // Only a bounded prefix is read: a large body is cut off, not downloaded.
  const reader = r.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let tooLarge = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.length > ${maxChars}) {
      tooLarge = true;
      try { await reader.cancel(); } catch (e) {}
      break;
    }
  }
  return { ok: true, status: r.status, url: r.url, headers, body: tooLarge ? "" : text, head: tooLarge ? text.slice(0, 4000) : undefined, tooLarge };
} catch (e) {
  return { ok: false, error: String((e && e.message) || e) };
}
`
}

/** Response headers that say a verification is being demanded. */
export function challengeInHeaders(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined
  const h = (name: string) => headers[name] ?? headers[name.toLowerCase()]
  if (/challenge/i.test(h("cf-mitigated") ?? "")) return "cf-mitigated: challenge"
  const waf = h("x-amzn-waf-action")
  if (waf && /^(captcha|challenge)$/i.test(waf)) return `x-amzn-waf-action: ${waf.toLowerCase()}`
  return undefined
}

// ------------------------------------------------------------- transport

export interface BrowserClock {
  now(): number
  sleep(ms: number, signal?: AbortSignal): Promise<void>
}

const systemClock: BrowserClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason)
      const t = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort)
        resolve()
      }, ms)
      const onAbort = () => {
        clearTimeout(t)
        reject(signal!.reason)
      }
      signal?.addEventListener("abort", onAbort, { once: true })
    }),
}

export interface BrowserPace {
  /** Shortest wait between two page actions. Default 2 000 ms. */
  minMs?: number
  /** Longest wait between two page actions. Default 6 000 ms. */
  maxMs?: number
  /** Shortest wait between two polls of `waitFor`. Default 500 ms. */
  pollMinMs?: number
  /** Longest wait between two polls of `waitFor`. Default 1 500 ms. */
  pollMaxMs?: number
  /** Source of randomness in [0, 1). Default `Math.random`. */
  random?: () => number
  clock?: BrowserClock
}

export interface BrowserTransportOptions {
  client: McpClient
  profile: BrowserToolProfile
  /** Fixed browser instance, sent as `instance` when the profile supports it. */
  instance?: string
  /** Reach every tool through one proxy tool. */
  proxy?: BrowserProxy
  /** Overrides the profile's tool names. */
  tools?: Partial<BrowserToolNames>
  pace?: BrowserPace
  /** Most pages (tabs opened, navigations and page transitions) one transport serves. Default 100. */
  maxPages?: number
  /** Timeout of one navigation. Default 60 000 ms. */
  navigationTimeoutMs?: number
  /** Timeout of one script. Default 30 000 ms. */
  evaluateTimeoutMs?: number
  /** Own deadline of each cleanup call (close a tab, list tabs). It does not depend on `signal`. Default 5 000 ms. */
  cleanupTimeoutMs?: number
  /**
   * How long `closeAll` waits for a create that gave up (timed out or was
   * cancelled) to land, before its final sweep. Only used when such a create
   * left a tab unaccounted for. Default 3 000 ms.
   */
  lateCreateGraceMs?: number
  /** Largest body `fetchInPage` returns, in characters. Default 5 000 000. */
  maxBodyChars?: number
  /** The run's signal: stops paced waits and the calls of an action. Cleanup ignores it. */
  signal?: AbortSignal
}

export interface BrowserTransportHandle extends BrowserTransport {
  /**
   * Close every tab this transport opened and has not closed yet, then every
   * tab still carrying one of its markers (a create that timed out and landed
   * late). Uses its own deadline, so it works after a cancellation. Never throws.
   */
  closeAll(): Promise<void>
  /** Tabs currently open (opened by this transport, not closed yet). */
  openPages(): BrowserPage[]
  /** Pages used so far against the cap. */
  pagesUsed(): number
  /** Tabs that were not closed because index-based cleanup could not take the ownership lock in time. They are still open in the browser. */
  leftOpen(): BrowserPage[]
  /** Can this transport list tabs? Without it, a tab whose creation timed out cannot be found afterwards. */
  canList(): Promise<boolean>
  /**
   * Health probe for `doctor`: open a blank tab, navigate it to a safe `data:`
   * URL, evaluate `1+1` in it, close it. Returns the evaluated value.
   */
  probe(): Promise<number>
}

interface Tab {
  /**
   * The browser's own id for the tab. For `explicit` profiles it is the id the
   * browser issued and it is the identity: every call addresses it. For
   * `selected` profiles it is the index in the page list, which this transport
   * keeps in step with its own opens and closes.
   */
  tab: string
  /** Last URL seen in the tab (`selected` profiles compare it to the listing; `explicit` ones never match by URL). */
  url: string
  /** The exact URL the tab was created with: a data URL with a full random token. */
  marker: string
}

const originOf = (url: string): string | undefined => {
  try {
    const u = new URL(url)
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined
  } catch {
    return undefined
  }
}

/** Same document, ignoring a fragment and a trailing slash. */
function sameDocument(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      const x = new URL(u)
      x.hash = ""
      return x.href.replace(/\/$/, "")
    } catch {
      return u
    }
  }
  return norm(a) === norm(b)
}

export function createBrowserTransport(options: BrowserTransportOptions): BrowserTransportHandle {
  const { client, profile, instance, proxy } = options
  const tools: BrowserToolNames = { ...profile.tools, ...options.tools }
  const clock = options.pace?.clock ?? systemClock
  const random = options.pace?.random ?? Math.random
  const minMs = Math.max(0, options.pace?.minMs ?? 2000)
  const maxMs = Math.max(minMs, options.pace?.maxMs ?? 6000)
  const pollMin = Math.max(1, options.pace?.pollMinMs ?? 500)
  const pollMax = Math.max(pollMin, options.pace?.pollMaxMs ?? 1500)
  const maxPages = options.maxPages ?? 100
  const navTimeout = options.navigationTimeoutMs ?? 60_000
  const evalTimeout = options.evaluateTimeoutMs ?? 30_000
  const cleanupTimeout = options.cleanupTimeoutMs ?? 5_000
  const lateGrace = options.lateCreateGraceMs ?? 3_000
  const maxBodyChars = options.maxBodyChars ?? 5_000_000
  const selecting = profile.addressing === "selected"

  /** Tabs this transport opened and has not closed: the only ones it ever touches. */
  const tabs = new Map<string, Tab>()
  /** Exact marker URLs of creates whose tab id was never learned (timed out, cancelled, unreadable). */
  const pending = new Set<string>()
  /** Creates still waiting for their reply. */
  const creating = new Set<Promise<unknown>>()
  let used = 0
  let seq = 0
  let lastActionAt: number | undefined
  /** `selected` profiles: how many pages the browser should list, given our own opens and closes. */
  let expectedCount: number | undefined
  /** Set by `probe()` for the one `open` it is about to make. */
  let internalOpen = false
  /** Pacing reservations go through one queue, so concurrent actions never share a slot. */
  let paceChain: Promise<void> = Promise.resolve()
  /**
   * The ownership lock: one per handle, separate from pacing. It serialises
   * verify, select, act, close, create registration, sweeps and the page
   * budget, so no two of them interleave and an index never changes between
   * the check and the call. The engine runs one browser task at a time, so it
   * costs nothing. Cleanup takes it with its own deadline and, if the lock is
   * still held then, acts anyway: it can only close what it can prove is its own.
   */
  let lockTail: Promise<void> = Promise.resolve()

  function acquire(deadlineMs?: number): Promise<{ release: () => void; held: boolean }> {
    let release!: () => void
    const mine = new Promise<void>((resolve) => {
      release = resolve
    })
    const before = lockTail
    lockTail = before.then(() => mine)
    if (deadlineMs === undefined) return before.then(() => ({ release, held: true }))
    return new Promise((resolve) => {
      let late = false
      const timer = setTimeout(() => {
        late = true
        // Not holding it: our place in the queue is given back at once.
        release()
        resolve({ release: () => undefined, held: false })
      }, deadlineMs)
      void before.then(() => {
        clearTimeout(timer)
        if (!late) resolve({ release, held: true })
      })
    })
  }

  async function locked<T>(fn: () => Promise<T>): Promise<T> {
    const { release } = await acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /**
   * Cleanup: the lock with its own deadline. `held` says whether it was got. A
   * mutation by index (index mode) is only ever made while it is held; id-addressed
   * cleanup is safe without it and goes ahead.
   */
  async function lockedCleanup<T>(fn: (held: boolean) => Promise<T>): Promise<T> {
    const { release, held } = await acquire(cleanupTimeout)
    try {
      return await fn(held)
    } finally {
      release()
    }
  }

  /** Tabs not closed because index-based cleanup could not take the lock in time. */
  const leftOpenIds = new Set<string>()

  function pause(signal?: AbortSignal): Promise<void> {
    const turn = paceChain.then(async () => {
      if (lastActionAt !== undefined) {
        const target = minMs + random() * (maxMs - minMs)
        const wait = Math.round(lastActionAt + target - clock.now())
        if (wait > 0) await clock.sleep(wait, signal ?? options.signal)
      }
      lastActionAt = clock.now()
    })
    paceChain = turn.catch(() => undefined)
    return turn
  }

  function fail(e: unknown, what: string): never {
    if (e instanceof TransportError) throw e
    if (e instanceof McpError) {
      const cause = e.kind === "http" && (e.status === 401 || e.status === 403) ? "blocked" : "network"
      throw new TransportError(cause, `browser ${what}: ${e.message}`, { origin: e, ...(e.status ? { status: e.status } : {}) })
    }
    throw new TransportError("network", `browser ${what}: ${client.scrub(e instanceof Error ? e.message : String(e))}`)
  }

  interface CallOptions {
    timeoutMs: number
    signal?: AbortSignal
    /** Cleanup: no run signal. */
    detached?: boolean
  }

  /** One tool call, through the proxy when there is one. An error result becomes a `TransportError`. */
  async function call(tool: string, args: Record<string, unknown>, o: CallOptions): Promise<McpToolResult> {
    // The client leaves the result as it is: the proxy wrapper and the profile's wrappers are decoded here, and only payload fields are scrubbed.
    const opts = { timeoutMs: o.timeoutMs, signal: o.detached ? undefined : (o.signal ?? options.signal), detached: o.detached, scrub: false }
    let result: McpToolResult
    try {
      result = proxy ? await client.callTool(proxy.tool, { alias: proxy.alias, toolName: tool, args }, opts) : await client.callTool(tool, args, opts)
    } catch (e) {
      return fail(e, tool)
    }
    if (proxy) result = unwrapProxy(result)
    if (result.isError) {
      // A diagnostic is remote text: scrubbed, as a whole, before it is read.
      const msg = textOf(client.scrubResult(result)).replace(/\s+/g, " ").trim().slice(0, 300) || "the tool reported an error"
      throw new TransportError("network", `browser ${tool}: ${msg}`)
    }
    return result
  }

  /** A proxy may hand back the inner result as JSON text; use it when it looks like one. */
  function unwrapProxy(result: McpToolResult): McpToolResult {
    if (result.isError) return result
    const text = textOf(result)
    if (!text.startsWith("{")) return result
    const parsed = tryJson(text)
    if (parsed.ok && isRecord(parsed.value) && Array.isArray(parsed.value.content)) return parsed.value as McpToolResult
    return result
  }

  function known(page: BrowserPage): Tab {
    const entry = tabs.get(page.id)
    if (!entry) throw new TransportError("network", `browser page ${page.id} was not opened by this transport (or is already closed)`)
    return entry
  }

  const cleanup: CallOptions = { timeoutMs: cleanupTimeout, detached: true }

  /** Tabs as the browser lists them, or undefined when the profile has no list tool or the call fails. */
  async function listTabs(o: CallOptions): Promise<ListedTab[] | undefined> {
    if (!tools.listTabs || !profile.args.listTabs || !profile.tabs) return undefined
    try {
      return profile.tabs(await call(tools.listTabs, profile.args.listTabs(instance), o))
    } catch {
      return undefined
    }
  }

  // ----- ownership
  //
  // `explicit` profiles: the id the browser issued is the identity, every call
  // addresses it, and nothing is ever matched by URL.
  //
  // `selected` profiles (exclusive mode): pages have only an index. Each page
  // is found once, by its exact marker URL. After that, ownership is continuity:
  // right before each call the pages are listed again, and the count must be the
  // one our own opens and closes produce and our page must still be at its index.
  // A page-controlled URL is never used to find a page. If continuity cannot be
  // re-established, nothing is done and the error is typed `blocked`.

  const lostOwnership = (why: string) =>
    new TransportError("blocked", `${why}: ownership of the page cannot be re-established (the chrome-devtools profile needs a browser session that no other client drives); nothing was done`)

  async function relist(o: CallOptions): Promise<ListedTab[]> {
    const listed = await listTabs(o)
    if (!listed) throw new TransportError("network", `browser ${tools.listTabs ?? "list"}: cannot list the pages, so ownership cannot be checked`)
    return listed
  }

  /** A page left the list: the pages after it move down by one. */
  function shiftAfter(index: number): void {
    for (const e of tabs.values()) {
      const n = Number(e.tab)
      if (n > index) e.tab = String(n - 1)
    }
  }

  /** Re-list and confirm our page by continuity. `moved`: its URL is not the one we last saw (a page transition, not an ownership failure). */
  async function establish(entry: Tab, o: CallOptions): Promise<{ mine: ListedTab; moved: boolean }> {
    let listed = await relist(o)
    if (expectedCount !== undefined && listed.length !== expectedCount && pending.size > 0) {
      // A create that gave up may have landed: close it by its exact marker, then look again.
      await sweepMarked()
      listed = await relist(o)
    }
    if (expectedCount === undefined || listed.length !== expectedCount) throw lostOwnership("the set of pages changed")
    const mine = listed.find((t) => t.id === entry.tab)
    if (!mine) throw lostOwnership("the page is gone")
    // A page that has not been navigated yet is known by its exact marker, token included: a page that is
    // anything else at the same index is a replacement, never "moved".
    if (entry.url === entry.marker && mine.url !== entry.marker) throw lostOwnership("another page is at the index of this one")
    return { mine, moved: !sameDocument(mine.url, entry.url) }
  }

  /** `selected` profiles: our page is the selected one, re-checked right now. Returns true when the page moved to another URL. */
  async function ensureOurs(entry: Tab, signal?: AbortSignal): Promise<boolean> {
    if (!selecting) return false
    const o = { timeoutMs: navTimeout, signal }
    const { mine, moved } = await establish(entry, o)
    if (moved) entry.url = mine.url
    if (mine.selected) return moved
    if (!tools.selectTab || !profile.args.selectTab) throw lostOwnership("the page is not selected")
    await call(tools.selectTab, profile.args.selectTab(mine.id, instance), o)
    const after = await relist(o)
    const now = after.find((t) => t.selected)
    if (after.length !== expectedCount || !now || now.id !== mine.id) throw lostOwnership("the selection changed")
    return moved
  }

  /** `selected` profiles: take the URL the listing shows for our page. */
  async function syncUrl(entry: Tab, signal?: AbortSignal): Promise<string> {
    const { mine } = await establish(entry, { timeoutMs: navTimeout, signal })
    entry.url = mine.url
    return mine.url
  }

  /**
   * A script is either an expression (`document.documentElement.outerHTML`) or a
   * function body that returns (`const a = 1; return a`). It is compiled here, never
   * run, only to tell which: it is an expression when `return (<script>)` compiles.
   */
  function asBody(script: string): string {
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (body: string) => unknown
      new AsyncFunction(`return (${script}\n)`)
      return `return (${script}\n)`
    } catch {
      return script
    }
  }

  function wrap(script: string): string {
    const body = asBody(script)
    return profile.script === "expression" ? `(async () => {\n${body}\n})()` : `async () => {\n${body}\n}`
  }

  async function evalRaw<T>(entry: Tab, script: string, o: { signal?: AbortSignal; timeoutMs?: number; ownKeys?: boolean }): Promise<T> {
    const result = await call(tools.evaluate, profile.args.evaluate(entry.tab, wrap(script), instance), { timeoutMs: o.timeoutMs ?? evalTimeout, signal: o.signal })
    let value: unknown
    try {
      value = profile.value(result)
    } catch (e) {
      // The profile's own reasons can quote the page.
      throw e instanceof TransportError ? new TransportError(e.cause, client.scrub(e.message), { status: e.status, url: e.url }) : e
    }
    // Decoded first; then the payload's strings are scrubbed, keys included.
    // Keys of an object this transport authored itself (the fetch result) are protocol, not page data: they stay; their values are scrubbed.
    return client.scrubValue(value, !o.ownKeys) as T
  }

  interface Checked {
    challenge?: boolean
    marker?: string
    url?: string
  }

  function challengeError(entry: Tab, r: Checked): TransportError {
    return new TransportError("challenge", `verification page detected on ${client.scrub(entry.url)} (${r.marker ?? "marker"}); not bypassed`, { url: client.scrub(entry.url) })
  }

  /**
   * Run a script in our page (no pacing: the caller paces public actions). When
   * the page has moved since we last looked, it is checked for a verification
   * page first, before anything else is asked of it.
   */
  async function run<T>(entry: Tab, script: string, o: { signal?: AbortSignal; timeoutMs?: number; check?: boolean; ownKeys?: boolean; scriptError?: (e: unknown) => unknown } = {}): Promise<T> {
    const moved = await ensureOurs(entry, o.signal)
    if (moved && !o.check) {
      used++
      const r = await evalRaw<Checked | null>(entry, CHALLENGE_SCRIPT, o)
      if (r?.challenge) throw challengeError(entry, r)
    }
    // `scriptError` sees only what the script itself raised: an error of the steps before it (the ownership check) never reaches it.
    return o.scriptError ? evalRaw<T>(entry, script, o).catch((e: unknown) => { throw o.scriptError!(e) }) : evalRaw<T>(entry, script, o)
  }

  /** A navigation is the unit of the page budget: the one that would exceed it is refused. */
  function takeBudget(): void {
    if (used >= maxPages) throw new TransportError("blocked", `page cap reached (${maxPages} pages in this run)`)
    used++
  }

  async function navigate(entry: Tab, url: string, o: { signal?: AbortSignal; free?: boolean; reserved?: boolean } = {}): Promise<void> {
    if (!o.free && !o.reserved) takeBudget()
    await ensureOurs(entry, o.signal)
    await call(tools.navigate, profile.args.navigate(entry.tab, url, instance), { timeoutMs: navTimeout, signal: o.signal })
    entry.url = url
    // The page may have followed redirects: take the URL it ended on.
    if (selecting) await syncUrl(entry, o.signal)
  }

  /**
   * Look at the page after an action: note where it is (a URL other than the
   * expected one is a real navigation, counted in the page budget) and raise
   * `challenge` on a verification page.
   */
  async function inspect(entry: Tab, expected: string, o: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<void> {
    const r = await run<Checked | null>(entry, CHALLENGE_SCRIPT, { ...o, check: true })
    let href = typeof r?.url === "string" && r.url ? r.url : entry.url
    if (selecting) href = await syncUrl(entry, o.signal)
    else entry.url = href
    if (!sameDocument(href, expected)) used++
    if (r?.challenge) throw challengeError(entry, r)
  }

  // ----- closing and sweeping

  /** Close one of our tabs. A `selected` profile re-establishes ownership first and closes nothing it cannot prove is its own. */
  async function closeTab(id: string): Promise<void> {
    const entry = tabs.get(id)
    if (!entry) return
    if (!selecting) {
      await call(tools.closeTab, profile.args.closeTab(entry.tab, instance), cleanup)
      tabs.delete(id)
      return
    }
    let index: string
    try {
      index = (await establish(entry, cleanup)).mine.id
    } catch (e) {
      // Not provably ours any more: forget it and close nothing.
      tabs.delete(id)
      throw e
    }
    await call(tools.closeTab, profile.args.closeTab(index, instance), cleanup)
    tabs.delete(id)
    if (expectedCount !== undefined) expectedCount--
    shiftAfter(Number(index))
  }

  /** Close the tabs whose URL is exactly the marker of a create that gave up. The exact URL carries a full random token. */
  async function sweepMarked(): Promise<void> {
    if (pending.size === 0) return
    const listed = await listTabs(cleanup)
    if (!listed) return
    const tracked = new Set([...tabs.values()].map((t) => t.tab))
    const orphans = listed.filter((t) => pending.has(t.url) && !tracked.has(t.id))
    // Highest index first, so closing one does not shift the next.
    orphans.sort((a, b) => Number(b.id) - Number(a.id))
    for (const t of orphans) {
      try {
        await call(tools.closeTab, profile.args.closeTab(t.id, instance), cleanup)
      } catch {
        continue
      }
      pending.delete(t.url)
      // It was never counted among our pages: only the pages after it move.
      if (selecting) shiftAfter(Number(t.id))
    }
  }

  /** Establish how many pages the browser lists before we create one. */
  async function baseline(): Promise<void> {
    const o = { timeoutMs: navTimeout }
    let listed = await relist(o)
    if (pending.size > 0) {
      // A create that gave up may have landed: it is closed by its exact marker, then we look again.
      await sweepMarked()
      listed = await relist(o)
    }
    // With no page of ours open, whatever is listed is the starting point.
    if (tabs.size === 0 || expectedCount === undefined) {
      expectedCount = listed.length
      return
    }
    if (listed.length !== expectedCount) throw lostOwnership("the set of pages changed")
  }

  /** The unlocked operations. Every public method takes the ownership lock around them. */
  const inner = {
    async open(url: string): Promise<BrowserPage> {
      const uncounted = internalOpen
      internalOpen = false
      const blank = url === "about:blank"
      if (!blank && !originOf(url)) throw new TransportError("blocked", `cannot open ${url}: only http and https pages`)
      // The slot is reserved under the lock, before any tab is created. A blank tab counts too: the cap bounds what the browser is asked to hold.
      if (!uncounted) takeBudget()
      try {
        // A full random token: no page can produce this URL by chance or by guessing.
        const marker = `data:text/html,collect-${globalThis.crypto.randomUUID()}`
        if (selecting) await baseline()
        pending.add(marker)
        const create = call(tools.newTab, profile.args.newTab(marker, instance), { timeoutMs: navTimeout })
        creating.add(create)
        void create.then(
          () => creating.delete(create),
          () => creating.delete(create),
        )
        let tab: string
        try {
          const created = await create
          if (selecting) {
            const listed = await relist({ timeoutMs: navTimeout })
            const found = listed.filter((t) => t.url === marker)
            if (found.length !== 1) throw lostOwnership("the new page cannot be identified")
            if (listed.length !== (expectedCount ?? -1) + 1) {
              // Another page appeared with ours: close ours (found by its exact marker) and stop.
              await call(tools.closeTab, profile.args.closeTab(found[0]!.id, instance), cleanup).catch(() => undefined)
              pending.delete(marker)
              throw lostOwnership("another page appeared while opening")
            }
            tab = found[0]!.id
            expectedCount = listed.length
          } else {
            let id = profile.tabId(created)
            // The browser did not name the tab: it is the one listed (in the reply, else by listing) with our exact marker.
            if (!id) id = profile.tabs?.(created)?.find((t) => t.url === marker)?.id
            if (!id) id = (await listTabs({ timeoutMs: navTimeout }))?.find((t) => t.url === marker)?.id
            if (!id) throw new TransportError("network", `browser ${tools.newTab}: the result carries no tab id`)
            tab = id
          }
        } catch (e) {
          // The tab may exist, or appear late: find it by its exact marker.
          await sweepMarked().catch(() => undefined)
          throw e
        }
        pending.delete(marker)
        // Id of the page handed out: unique even when the browser reuses tab ids.
        const id = `${tab}#${++seq}`
        const entry: Tab = { tab, url: marker, marker }
        tabs.set(id, entry)
        const page: BrowserPage = { id, url }
        try {
          if (profile.verifyRouting) {
            // The calls name the page by id: make sure the server really ran a script there (routing can be switched off).
            const here = await evalRaw<string>(entry, "return location.href", {})
            if (here !== marker) {
              throw new TransportError("blocked", "the server did not route a call to the page it was named for: either page-id routing is off, or this server names pages by index (then use --browser-profile chrome-devtools-index); refusing to go on, nothing was done")
            }
          }
          if (!blank) {
            await navigate(entry, url, { reserved: true })
            await inspect(entry, url)
          }
          return page
        } catch (e) {
          // The caller never receives the page, so it cannot close it.
          await closeTab(id).catch(() => undefined)
          throw e
        }
      } catch (e) {
        // A page that was never handed out gives its slot back: failures do not eat the budget. Best effort: if the
        // browser is so degraded that the tab could not be closed either, the soft cap can be exceeded until it recovers.
        if (!uncounted) used = Math.max(0, used - 1)
        throw e
      }
    },

    async evaluate<T>(page: BrowserPage, script: string): Promise<T> {
      const entry = known(page)
      const before = entry.url
      const value = await run<T>(entry, script)
      // The page may have moved to a verification page while the script ran.
      await inspect(entry, before)
      return value
    },

    async fetchInPage(page: BrowserPage, request: HttpRequest): Promise<HttpResponse> {
      const entry = known(page)
      const method = (request.method ?? "GET").toUpperCase()
      if (method !== "GET" && method !== "HEAD") {
        throw new TransportError("blocked", `the browser transport is read-only: ${method} is not allowed`, { url: client.scrub(request.url) })
      }
      const origin = originOf(request.url)
      if (!origin) throw new TransportError("blocked", `cannot fetch ${request.url}: only http and https URLs`, { url: client.scrub(request.url) })
      if (originOf(entry.url) !== origin) {
        await navigate(entry, `${origin}/`, { signal: request.signal })
        await inspect(entry, `${origin}/`, { signal: request.signal })
      }
      const headers = Object.fromEntries(Object.entries(request.headers ?? {}).filter(([k]) => k.toLowerCase() !== "cookie"))
      const beforeFetch = entry.url
      const r = await run<InPageFetchResult>(entry, fetchScript(request.url, method, headers, maxBodyChars), { signal: request.signal, ownKeys: true })
      // The page may have moved (to a verification page) while the fetch ran: look before returning anything.
      await inspect(entry, beforeFetch, { signal: request.signal })
      if (!r || !r.ok) {
        throw new TransportError("blocked", `in-page fetch of ${request.url} failed (cross-origin or CORS): ${r?.error ?? "no detail"}`, { url: client.scrub(request.url) })
      }
      const status = r.status ?? 0
      // Headers first: a verification demand is never reported as "too large", and its body was not read.
      const byHeader = challengeInHeaders(r.headers)
      if (byHeader) throw new TransportError("challenge", `verification demanded by the response of ${request.url} (${byHeader}); not bypassed`, { url: client.scrub(request.url), status })
      if (r.tooLarge) {
        const inHead = detectChallengeInBody(status, r.headers?.["content-type"], r.head ?? "")
        if (inHead) throw new TransportError("challenge", `verification page in the response of ${request.url} (${inHead}); not bypassed`, { url: client.scrub(request.url), status })
        throw new TransportError("empty", `response of ${request.url} is larger than ${maxBodyChars} characters`, { url: client.scrub(request.url) })
      }
      const body = r.body ?? ""
      const marker = detectChallengeInBody(status, r.headers?.["content-type"], body)
      if (marker) throw new TransportError("challenge", `verification page in the response of ${request.url} (${marker}); not bypassed`, { url: client.scrub(request.url), status })
      return { status, headers: r.headers ?? {}, body: new TextEncoder().encode(body), url: client.scrub(r.url ?? request.url) }
    },

    async close(page: BrowserPage) {
      try {
        await closeTab(page.id)
      } catch (e) {
        fail(e, tools.closeTab)
      }
    },

    async closeAll() {
      for (const id of [...tabs.keys()]) await closeTab(id).catch(() => undefined)
      // Creates still waiting for a reply settle, or reach their own deadline, before the last look.
      if (creating.size > 0) await Promise.race([Promise.allSettled([...creating]), clock.sleep(cleanupTimeout)]).catch(() => undefined)
      await sweepMarked().catch(() => undefined)
      if (pending.size > 0 && (await listTabs(cleanup)) !== undefined) {
        // A create that gave up may still land: wait a grace period, then one final sweep.
        await clock.sleep(lateGrace).catch(() => undefined)
        await sweepMarked().catch(() => undefined)
      }
    },

    async probe() {
      // The probe tab is the transport's own: `open` reads this flag before it first awaits, so it never counts.
      internalOpen = true
      const page = await inner.open("about:blank")
      let value: number | undefined
      let failure: unknown
      try {
        const entry = known(page)
        // A safe document that loads at once, with nothing in it.
        await navigate(entry, "data:text/html,collect-probe", { free: true })
        const probed = await run<[number, string]>(entry, "return [1+1, location.href]")
        // The script must have run on the probe page itself, not on whatever the server had selected.
        if (!Array.isArray(probed) || probed[1] !== "data:text/html,collect-probe") {
          throw new TransportError("blocked", "the probe script did not run on the probe tab (is page-id routing off?)")
        }
        value = probed[0]
      } catch (e) {
        failure = e
      }
      // A probe tab that cannot be closed means the browser is not healthy: reported, not swallowed.
      let closeFailure: unknown
      try {
        await closeTab(page.id)
      } catch (e) {
        closeFailure = e
      }
      if (failure) throw failure
      if (closeFailure) {
        const why = closeFailure instanceof Error ? closeFailure.message : String(closeFailure)
        throw new TransportError("network", `the probe tab could not be closed: ${client.scrub(why)}`, { origin: closeFailure })
      }
      return value as number
    },
  }

  const api: BrowserTransportHandle = {
    // Pacing first, outside the lock: a wait never holds the ownership lock.
    open: async (url) => {
      await pause()
      return locked(() => inner.open(url))
    },
    evaluate: async <T>(page: BrowserPage, script: string) => {
      await pause()
      return locked(() => inner.evaluate<T>(page, script))
    },
    fetchInPage: async (page, request) => {
      await pause(request.signal)
      return locked(() => inner.fetchInPage(page, request))
    },

    async scroll(page: BrowserPage, opts: BrowserScrollOptions = {}) {
      const entry = known(page)
      const steps = Math.max(1, opts.steps ?? 1)
      const pixels = opts.pixels ?? 0
      for (let i = 0; i < steps; i++) {
        await pause()
        await locked(async () => {
          const before = entry.url
          await run(entry, `window.scrollBy(0, ${pixels > 0 ? pixels : "window.innerHeight"}); return true;`)
          // More content may have loaded, or the page may have moved to a verification page.
          await inspect(entry, before)
        })
      }
    },

    async waitFor(page: BrowserPage, opts: BrowserWaitOptions) {
      const entry = known(page)
      if (!opts.selector && !opts.predicate) throw new TransportError("network", "waitFor needs a selector or a predicate")
      const timeoutMs = opts.timeoutMs ?? 15_000
      const check = opts.selector
        ? `return document.querySelector(${JSON.stringify(opts.selector)}) !== null;`
        : `return Boolean(await (async () => {\n${opts.predicate}\n})());`
      const what = opts.selector ?? "the predicate"
      await pause()
      const startedAt = clock.now()
      const left = () => timeoutMs - (clock.now() - startedAt)
      for (;;) {
        // One poll is one locked unit; the wait between polls is not.
        const found = await locked(async () => {
          const before = entry.url
          let hit = false
          // What is left of the deadline, read once: it bounds this poll and says whether the bound is the deadline.
          const remaining = left()
          const bound = Math.max(1, Math.min(evalTimeout, remaining))
          const byDeadline = remaining <= evalTimeout
          // The deadline ends the wait as `empty` only for the poll's script, recognised where the script is run: a timeout of the
          // steps before it (the ownership check, with the navigation timeout) stays what it was, `network`.
          hit = await run<boolean>(entry, check, {
            timeoutMs: bound,
            scriptError: e => {
              // The deadline is reached when the clock says so, or when the poll bounded by it ran out: its timer may fire just before `left()` drops to 0.
              const ranOut = e instanceof TransportError && e.origin instanceof McpError && e.origin.kind === "timeout"
              return left() <= 0 || (byDeadline && ranOut) ? new TransportError("empty", `timed out after ${timeoutMs} ms waiting for ${what}`) : e
            },
          })
          // After every poll: the page may have moved to a verification page, which also explains a timeout.
          await inspect(entry, before)
          return hit
        })
        if (found) return
        if (left() <= 0) throw new TransportError("empty", `timed out after ${timeoutMs} ms waiting for ${what}`)
        // A minimum interval between polls, irregular like the rest.
        await clock.sleep(Math.min(left(), Math.round(pollMin + random() * (pollMax - pollMin))), options.signal)
      }
    },

    // Cleanup takes the lock with its own deadline.
    close: (page) =>
      lockedCleanup(async (held) => {
        if (selecting && !held) {
          // An index-based close without the lock could hit another page: it is not done.
          if (tabs.has(page.id)) leftOpenIds.add(page.id)
          throw new TransportError("blocked", "the tab was left open: the ownership lock could not be taken in time, and it cannot be closed by index without it")
        }
        return inner.close(page)
      }),
    closeAll: () =>
      lockedCleanup(async (held) => {
        if (selecting && !held) {
          for (const id of tabs.keys()) leftOpenIds.add(id)
          return
        }
        return inner.closeAll()
      }),
    probe: () => locked(() => inner.probe()),

    openPages: () => [...tabs.entries()].map(([id, e]) => ({ id, url: client.scrub(e.url) })),
    leftOpen: () => [...leftOpenIds].filter((id) => tabs.has(id)).map((id) => ({ id, url: client.scrub(tabs.get(id)!.url) })),
    pagesUsed: () => used,
    canList: async () => (await listTabs(cleanup)) !== undefined,
  }
  return api
}
