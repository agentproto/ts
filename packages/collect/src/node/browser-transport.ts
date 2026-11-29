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

/** Lines `<index>: <url> [selected]` of a `list_pages` or `new_page` result. */
function listFromLines(result: McpToolResult): ListedTab[] {
  const out: ListedTab[] = []
  for (const line of textOf(result).split(/\r?\n/)) {
    const m = /^\s*(\d+):\s+(\S+)(.*)$/.exec(line)
    if (m) out.push({ id: m[1]!, url: m[2]!, ...(/\[selected\]/.test(m[3]!) ? { selected: true } : {}) })
  }
  return out
}

/**
 * `chrome-devtools`: `new_page`, `navigate_page`, `evaluate_script` with a
 * `function` argument, `close_page`, `select_page` and `list_pages`. Pages are
 * addressed by index and the tools act on the selected page, so the transport
 * selects its page before each call and checks, by listing the pages, that the
 * selected page is still the one it opened (it fails with a typed error if
 * not). This profile requires a browser session that no other client drives.
 */
export const CHROME_DEVTOOLS_PROFILE: BrowserToolProfile = {
  name: "chrome-devtools",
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
  tabId(result) {
    // `new_page` lists every page and appends the new one, which is not marked selected in the background.
    const pages = listFromLines(result)
    return pages.length ? pages[pages.length - 1]!.id : undefined
  },
  tabs: listFromLines,
  value: unwrapFenced,
}

export function browserProfile(name: string): BrowserToolProfile {
  if (name === "tab-tools") return TAB_TOOLS_PROFILE
  if (name === "chrome-devtools") return CHROME_DEVTOOLS_PROFILE
  throw new Error(`unknown browser profile "${name}" (use chrome-devtools or tab-tools)`)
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
  if (profile.addressing === "selected" && t.listTabs) names.push(t.listTabs)
  return names
}

// ----------------------------------------------------- page-side scripts

/**
 * Function body run in the page after a navigation or a page transition.
 * Returns `{ challenge, marker?, url }`. Markers are generic signs of a bot-check
 * interstitial:
 * - elements: a challenge form or running-check container, a turnstile,
 *   captcha or bot-check iframe, a captcha widget;
 * - a short page (under 3 000 characters of text) whose text asks to verify
 *   the visitor is human, says the browser is being checked, or denies access;
 * - a title such as "Just a moment..." or "Attention Required".
 * Long pages are never judged on text alone, so an article that talks about
 * captchas is not a challenge.
 */
export const CHALLENGE_SCRIPT = `
const __check = () => {
const selectors = [
  "#challenge-form", "#cf-challenge-running", "#challenge-running", ".cf-turnstile",
  'iframe[src*="challenges.cloudflare.com"]', 'iframe[src*="hcaptcha.com"]', 'iframe[src*="recaptcha"]',
  ".g-recaptcha", ".h-captcha", "#px-captcha", "#sec-if-cpt-container", "#captcha-form", 'form[action*="captcha" i]',
];
for (const s of selectors) {
  let el = null;
  try { el = document.querySelector(s); } catch (e) {}
  if (el) return { challenge: true, marker: s };
}
const title = String(document.title || "").toLowerCase();
for (const t of ["just a moment", "attention required", "access denied", "are you a robot", "security check", "verify you are human"]) {
  if (title.includes(t)) return { challenge: true, marker: "title: " + t };
}
const body = document.body ? String(document.body.innerText || "") : "";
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

const HTML_CHALLENGE_MARKERS = [
  "cf-turnstile",
  "challenges.cloudflare.com",
  "g-recaptcha",
  "h-captcha",
  "px-captcha",
  "cf-challenge-running",
  "sec-if-cpt-container",
]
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
  if (html) for (const m of HTML_CHALLENGE_MARKERS) if (lower.includes(m)) return m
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
  const text = ${JSON.stringify(method)} === "HEAD" ? "" : await r.text();
  const headers = {};
  r.headers.forEach((v, k) => { headers[k] = v; });
  const tooLarge = text.length > ${maxChars};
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
}

interface Tab {
  /** Id the browser knows the tab by (an index for `selected` profiles; it can shift). */
  tab: string
  /** Last URL seen in the tab. */
  url: string
  /** Marker URL the tab was created with. */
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
  const maxBodyChars = options.maxBodyChars ?? 5_000_000
  const selecting = profile.addressing === "selected"
  /** Marks every tab of this transport, so a tab it could not track can still be found. */
  const token = globalThis.crypto.randomUUID().slice(0, 8)
  const markerPrefix = `data:text/html,collect-${token}-`

  /** Tabs this transport opened and has not closed: the only ones it ever touches. */
  const tabs = new Map<string, Tab>()
  let used = 0
  let seq = 0
  let lastActionAt: number | undefined

  async function pause(signal?: AbortSignal): Promise<void> {
    if (lastActionAt !== undefined) {
      const target = minMs + random() * (maxMs - minMs)
      const wait = Math.round(lastActionAt + target - clock.now())
      if (wait > 0) await clock.sleep(wait, signal ?? options.signal)
    }
    lastActionAt = clock.now()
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
    const opts = { timeoutMs: o.timeoutMs, signal: o.detached ? undefined : (o.signal ?? options.signal), detached: o.detached }
    let result: McpToolResult
    try {
      result = proxy ? await client.callTool(proxy.tool, { alias: proxy.alias, toolName: tool, args }, opts) : await client.callTool(tool, args, opts)
    } catch (e) {
      return fail(e, tool)
    }
    if (proxy) result = unwrapProxy(result)
    if (result.isError) {
      const msg = textOf(result).replace(/\s+/g, " ").trim().slice(0, 300) || "the tool reported an error"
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

  /** Tabs as the browser lists them, or undefined when the profile has no list tool or the call fails. */
  async function listTabs(o: CallOptions): Promise<ListedTab[] | undefined> {
    if (!tools.listTabs || !profile.args.listTabs || !profile.tabs) return undefined
    try {
      return profile.tabs(await call(tools.listTabs, profile.args.listTabs(instance), o))
    } catch {
      return undefined
    }
  }

  /** Is this listed tab the one `entry` describes: it shows the URL we last saw, or still carries our marker. */
  const isOurs = (entry: Tab, t: ListedTab) => t.url === entry.url || t.url.includes(entry.marker)

  /**
   * Our tab among the listed ones. By id when that tab is recognisably ours,
   * else the single tab that is. Never by origin alone: a stale index can sit
   * on another page of the same site, and acting on it would read the wrong page.
   */
  function locate(entry: Tab, listed: ListedTab[]): ListedTab | undefined {
    const matches = listed.filter((t) => isOurs(entry, t))
    if (matches.length === 1) return matches[0]
    // Several tabs look like ours. Tabs keep their order when others close, so when as many listed tabs show
    // the URL as we track tabs on it, the n-th tracked one is the n-th listed one.
    const twins = [...tabs.values()].filter((e) => e.url === entry.url)
    const sameUrl = matches.filter((t) => t.url === entry.url)
    if (twins.length > 1 && sameUrl.length === twins.length && twins.includes(entry)) return sameUrl[twins.indexOf(entry)]
    // Otherwise the index is trusted only when no other tab of ours could be mistaken for this one.
    const byId = matches.find((t) => t.id === entry.tab)
    return byId && twins.length <= 1 ? byId : undefined
  }

  /** Indices shift when a page closes: follow every tracked tab to where the listing puts it now. */
  function refreshIds(listed: ListedTab[]): void {
    for (const e of tabs.values()) {
      const found = locate(e, listed)
      if (found) e.tab = found.id
    }
  }

  /** `selected` profiles: make our page the selected one, and check that it is. A typed error otherwise. */
  async function ensureOurs(entry: Tab, signal?: AbortSignal): Promise<void> {
    if (!selecting) return
    const o = { timeoutMs: navTimeout, signal }
    const notOurs = (why: string) =>
      new TransportError("blocked", `${why}: the page this transport opened is not the selected one (another client drives this browser); nothing was run`)
    let listed = await listTabs(o)
    if (!listed) throw new TransportError("network", `browser ${tools.listTabs ?? "list"}: cannot list the pages, so the selected page cannot be checked`)
    refreshIds(listed)
    const mine = locate(entry, listed)
    if (!mine) throw notOurs("page not found")
    entry.tab = mine.id
    if (mine.selected) return
    if (!tools.selectTab || !profile.args.selectTab) throw notOurs("page not selected")
    await call(tools.selectTab, profile.args.selectTab(mine.id, instance), o)
    listed = await listTabs(o)
    const now = listed?.find((t) => t.selected)
    if (!now || now.id !== mine.id) throw notOurs("selection changed")
  }

  function wrap(script: string): string {
    return profile.script === "expression" ? `(async () => {\n${script}\n})()` : `async () => {\n${script}\n}`
  }

  /** Run a script in our page (no pacing: the caller paces public actions). */
  async function run<T>(entry: Tab, script: string, signal?: AbortSignal): Promise<T> {
    await ensureOurs(entry, signal)
    const result = await call(tools.evaluate, profile.args.evaluate(entry.tab, wrap(script), instance), { timeoutMs: evalTimeout, signal })
    return profile.value(result) as T
  }

  async function navigate(entry: Tab, url: string, signal?: AbortSignal): Promise<void> {
    await ensureOurs(entry, signal)
    await call(tools.navigate, profile.args.navigate(entry.tab, url, instance), { timeoutMs: navTimeout, signal })
    entry.url = url
    if (selecting) {
      // The page may have followed redirects: take the URL it ended on.
      const sel = (await listTabs({ timeoutMs: navTimeout, signal }))?.find((t) => t.selected && t.id === entry.tab)
      if (sel) entry.url = sel.url
    }
  }

  /**
   * Look at the page after a navigation or a page transition: note where it
   * is (a URL other than the expected one is a real navigation, counted in
   * the page budget) and raise `challenge` on a verification page.
   */
  async function inspect(entry: Tab, expected: string, signal?: AbortSignal): Promise<void> {
    const r = await run<{ challenge?: boolean; marker?: string; url?: string } | null>(entry, CHALLENGE_SCRIPT, signal)
    if (typeof r?.url === "string" && r.url) {
      if (!sameDocument(r.url, expected)) used++
      entry.url = r.url
    }
    if (r?.challenge) {
      throw new TransportError("challenge", `verification page detected on ${entry.url} (${r.marker ?? "marker"}); not bypassed`, { url: entry.url })
    }
  }

  function takePage(): void {
    if (used >= maxPages) throw new TransportError("blocked", `page cap reached (${maxPages} pages in this run)`)
    used++
  }

  const cleanup: CallOptions = { timeoutMs: cleanupTimeout, detached: true }

  /** Close one of our tabs. A `selected` profile finds it again first: it never closes a page it cannot recognise. */
  async function closeTab(id: string): Promise<void> {
    const entry = tabs.get(id)
    if (!entry) return
    let target = entry.tab
    if (selecting) {
      const listed = await listTabs(cleanup)
      if (!listed) throw new TransportError("network", `browser ${tools.listTabs ?? "list"}: cannot list the pages, so the tab cannot be closed safely`)
      refreshIds(listed)
      const mine = locate(entry, listed)
      if (!mine) {
        // Gone, or no longer recognisable: never close another page in its place.
        tabs.delete(id)
        return
      }
      target = mine.id
    }
    await call(tools.closeTab, profile.args.closeTab(target, instance), cleanup)
    // Kept until the tool succeeded, so a failed close can be retried (`closeAll`).
    tabs.delete(id)
  }

  /** Close the tabs that carry our marker and that we do not track (a create that timed out and landed late). */
  async function sweepMarked(): Promise<void> {
    const listed = await listTabs(cleanup)
    if (!listed) return
    const trackedIds = new Set([...tabs.values()].map((t) => t.tab))
    const orphans = listed.filter((t) => t.url.startsWith(markerPrefix) && !trackedIds.has(t.id))
    // Highest index first, so closing one does not shift the next.
    orphans.sort((a, b) => Number(b.id) - Number(a.id))
    for (const t of orphans) {
      await call(tools.closeTab, profile.args.closeTab(t.id, instance), cleanup).catch(() => undefined)
    }
  }

  return {
    async open(url) {
      if (!originOf(url) && url !== "about:blank") throw new TransportError("blocked", `cannot open ${url}: only http and https pages`)
      takePage()
      await pause()
      const marker = `${markerPrefix}${++seq}`
      let tab: string | undefined
      try {
        const created = await call(tools.newTab, profile.args.newTab(marker, instance), { timeoutMs: navTimeout })
        tab = profile.tabId(created)
        if (selecting || !tab) {
          const found = (await listTabs({ timeoutMs: navTimeout }))?.find((t) => t.url.includes(marker))
          tab = found?.id ?? tab
        }
        if (!tab) throw new TransportError("network", `browser ${tools.newTab}: the result carries no tab id`)
      } catch (e) {
        // The tab may exist, or appear late: find it by its marker.
        await sweepMarked().catch(() => undefined)
        throw e
      }
      // Id of the page handed out: unique even when the browser reuses tab ids.
      const id = `${tab}#${seq}`
      const entry: Tab = { tab, url: marker, marker }
      tabs.set(id, entry)
      const page: BrowserPage = { id, url }
      try {
        if (url !== "about:blank") {
          await navigate(entry, url)
          await inspect(entry, url)
        }
        return page
      } catch (e) {
        // The caller never receives the page, so it cannot close it.
        await closeTab(id).catch(() => undefined)
        throw e
      }
    },

    async evaluate<T>(page: BrowserPage, script: string): Promise<T> {
      const entry = known(page)
      await pause()
      return run<T>(entry, script)
    },

    async fetchInPage(page: BrowserPage, request: HttpRequest): Promise<HttpResponse> {
      const entry = known(page)
      const method = (request.method ?? "GET").toUpperCase()
      if (method !== "GET" && method !== "HEAD") {
        throw new TransportError("blocked", `the browser transport is read-only: ${method} is not allowed`, { url: request.url })
      }
      const origin = originOf(request.url)
      if (!origin) throw new TransportError("blocked", `cannot fetch ${request.url}: only http and https URLs`, { url: request.url })
      await pause(request.signal)
      if (originOf(entry.url) !== origin) {
        takePage()
        await navigate(entry, `${origin}/`, request.signal)
        await inspect(entry, `${origin}/`, request.signal)
      }
      const headers = Object.fromEntries(Object.entries(request.headers ?? {}).filter(([k]) => k.toLowerCase() !== "cookie"))
      const r = await run<InPageFetchResult>(entry, fetchScript(request.url, method, headers, maxBodyChars), request.signal)
      if (!r || !r.ok) {
        throw new TransportError("blocked", `in-page fetch of ${request.url} failed (cross-origin or CORS): ${r?.error ?? "no detail"}`, { url: request.url })
      }
      const status = r.status ?? 0
      // Checked before the size check discards the body: a verification demand is never reported as "too large".
      const byHeader = challengeInHeaders(r.headers)
      if (byHeader) throw new TransportError("challenge", `verification demanded by the response of ${request.url} (${byHeader}); not bypassed`, { url: request.url, status })
      if (r.tooLarge) {
        const inHead = detectChallengeInBody(status, r.headers?.["content-type"], r.head ?? "")
        if (inHead) throw new TransportError("challenge", `verification page in the response of ${request.url} (${inHead}); not bypassed`, { url: request.url, status })
        throw new TransportError("empty", `response of ${request.url} is larger than ${maxBodyChars} characters`, { url: request.url })
      }
      const body = r.body ?? ""
      const marker = detectChallengeInBody(status, r.headers?.["content-type"], body)
      if (marker) throw new TransportError("challenge", `verification page in the response of ${request.url} (${marker}); not bypassed`, { url: request.url, status })
      return { status, headers: r.headers ?? {}, body: new TextEncoder().encode(body), url: r.url ?? request.url }
    },

    async scroll(page: BrowserPage, opts: BrowserScrollOptions = {}) {
      const entry = known(page)
      const steps = Math.max(1, opts.steps ?? 1)
      const pixels = opts.pixels ?? 0
      for (let i = 0; i < steps; i++) {
        await pause()
        const before = entry.url
        await run(entry, `window.scrollBy(0, ${pixels > 0 ? pixels : "window.innerHeight"}); return true;`)
        // More content may have loaded, or the page may have moved to a verification page.
        await inspect(entry, before)
      }
    },

    async waitFor(page: BrowserPage, opts: BrowserWaitOptions) {
      const entry = known(page)
      if (!opts.selector && !opts.predicate) throw new TransportError("network", "waitFor needs a selector or a predicate")
      const timeoutMs = opts.timeoutMs ?? 15_000
      const check = opts.selector
        ? `return document.querySelector(${JSON.stringify(opts.selector)}) !== null;`
        : `return Boolean(await (async () => {\n${opts.predicate}\n})());`
      const before = entry.url
      await pause()
      const startedAt = clock.now()
      let timedOut = false
      for (;;) {
        if (await run<boolean>(entry, check)) break
        const left = timeoutMs - (clock.now() - startedAt)
        if (left <= 0) {
          timedOut = true
          break
        }
        // A minimum interval between polls, irregular like the rest.
        await clock.sleep(Math.min(left, Math.round(pollMin + random() * (pollMax - pollMin))), options.signal)
      }
      // The page may have moved to a verification page while we waited: that explains a timeout.
      await inspect(entry, before)
      if (timedOut) throw new TransportError("empty", `timed out after ${timeoutMs} ms waiting for ${opts.selector ?? "the predicate"}`)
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
      await sweepMarked().catch(() => undefined)
    },

    openPages: () => [...tabs.entries()].map(([id, e]) => ({ id, url: e.url })),
    pagesUsed: () => used,
  }
}
