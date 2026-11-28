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
  /** Makes a tab the current one, for browsers where tools act on the selected tab. Optional. */
  selectTab?: string
}

export interface BrowserToolProfile {
  name: string
  tools: BrowserToolNames
  /** How `evaluate` receives code: an `expression` to run, or a `function` to call. */
  script: "expression" | "function"
  /** Arguments of each tool. `instance` is the fixed browser instance, when one is set. */
  args: {
    newTab(instance?: string): Record<string, unknown>
    navigate(tab: string, url: string, instance?: string): Record<string, unknown>
    evaluate(tab: string, code: string, instance?: string): Record<string, unknown>
    closeTab(tab: string, instance?: string): Record<string, unknown>
    selectTab?(tab: string, instance?: string): Record<string, unknown>
  }
  /** The tab id a `newTab` result carries. */
  tabId(result: McpToolResult): string | undefined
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

/**
 * `tab-tools`: `browser_new_tab`, `browser_navigate`,
 * `browser_evaluate { expression, tabId, instance }`, `browser_close_tab`.
 * The evaluate result is JSON text `{ value, truncated }` in `content[0].text`.
 */
export const TAB_TOOLS_PROFILE: BrowserToolProfile = {
  name: "tab-tools",
  tools: { newTab: "browser_new_tab", navigate: "browser_navigate", evaluate: "browser_evaluate", closeTab: "browser_close_tab" },
  script: "expression",
  args: {
    newTab: (instance) => ({ url: "about:blank", focus: false, ...(instance ? { instance } : {}) }),
    navigate: (tabId, url, instance) => ({ url, tabId, ...(instance ? { instance } : {}) }),
    evaluate: (tabId, expression, instance) => ({ expression, tabId, ...(instance ? { instance } : {}) }),
    closeTab: (tabId, instance) => ({ tabId, ...(instance ? { instance } : {}) }),
  },
  tabId: tabIdFromJson,
  value: unwrapValueJson,
}

/**
 * `chrome-devtools`: `new_page`, `navigate_page`, `evaluate_script` with a
 * `function` argument, `close_page`, and `select_page` to make the tab current.
 * Pages are addressed by index, so tab ids are the indexes as strings.
 */
export const CHROME_DEVTOOLS_PROFILE: BrowserToolProfile = {
  name: "chrome-devtools",
  tools: { newTab: "new_page", navigate: "navigate_page", evaluate: "evaluate_script", closeTab: "close_page", selectTab: "select_page" },
  script: "function",
  args: {
    newTab: () => ({ url: "about:blank", background: true }),
    navigate: (_tab, url) => ({ type: "url", url }),
    evaluate: (_tab, code) => ({ function: code }),
    closeTab: (tab) => ({ pageIdx: Number(tab) }),
    selectTab: (tab) => ({ pageIdx: Number(tab), bringToFront: false }),
  },
  tabId(result) {
    // `new_page` lists every page and appends the new one, which is not marked selected in the background.
    const lines = textOf(result).split(/\r?\n/).map((l) => /^\s*(\d+):/.exec(l)).filter((m): m is RegExpExecArray => m !== null)
    return lines.length ? lines[lines.length - 1]![1] : undefined
  },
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

/** Tool names a profile needs, as the browser or the proxy names them. */
export function requiredTools(profile: BrowserToolProfile, overrides: Partial<BrowserToolNames> = {}): string[] {
  const t = { ...profile.tools, ...overrides }
  return [t.newTab, t.navigate, t.evaluate, t.closeTab]
}

// ----------------------------------------------------- page-side scripts

/**
 * Function body run in the page after a navigation. Returns
 * `{ challenge, marker? }`. Markers are generic signs of a bot-check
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
  return { ok: true, status: r.status, url: r.url, headers, body: tooLarge ? "" : text, tooLarge };
} catch (e) {
  return { ok: false, error: String((e && e.message) || e) };
}
`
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
  /** Most pages (tabs opened plus origin navigations) one transport serves. Default 100. */
  maxPages?: number
  /** Timeout of one navigation. Default 60 000 ms. */
  navigationTimeoutMs?: number
  /** Timeout of one script. Default 30 000 ms. */
  evaluateTimeoutMs?: number
  /** Largest body `fetchInPage` returns, in characters. Default 5 000 000. */
  maxBodyChars?: number
}

export interface BrowserTransportHandle extends BrowserTransport {
  /** Close every tab this transport opened and has not closed yet. Never throws. */
  closeAll(): Promise<void>
  /** Tabs currently open (opened by this transport, not closed yet). */
  openPages(): BrowserPage[]
  /** Pages used so far against the cap. */
  pagesUsed(): number
}

const originOf = (url: string): string | undefined => {
  try {
    const u = new URL(url)
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : undefined
  } catch {
    return undefined
  }
}

export function createBrowserTransport(options: BrowserTransportOptions): BrowserTransportHandle {
  const { client, profile, instance, proxy } = options
  const tools: BrowserToolNames = { ...profile.tools, ...options.tools }
  const clock = options.pace?.clock ?? systemClock
  const random = options.pace?.random ?? Math.random
  const minMs = Math.max(0, options.pace?.minMs ?? 2000)
  const maxMs = Math.max(minMs, options.pace?.maxMs ?? 6000)
  const maxPages = options.maxPages ?? 100
  const navTimeout = options.navigationTimeoutMs ?? 60_000
  const evalTimeout = options.evaluateTimeoutMs ?? 30_000
  const maxBodyChars = options.maxBodyChars ?? 5_000_000

  /** Tabs this transport opened and has not closed: the only ones it ever touches. */
  const tabs = new Map<string, { tab: string; url: string }>()
  let used = 0
  let lastActionAt: number | undefined
  let selected: string | undefined

  async function pause(signal?: AbortSignal): Promise<void> {
    if (lastActionAt !== undefined) {
      const target = minMs + random() * (maxMs - minMs)
      const wait = Math.round(lastActionAt + target - clock.now())
      if (wait > 0) await clock.sleep(wait, signal)
    }
    lastActionAt = clock.now()
  }

  function fail(e: unknown, what: string): never {
    if (e instanceof TransportError) throw e
    if (e instanceof McpError) {
      const cause = e.kind === "http" && (e.code === 401 || e.code === 403) ? "blocked" : "network"
      throw new TransportError(cause, `browser ${what}: ${e.message}`, { origin: e, ...(e.kind === "http" && e.code ? { status: e.code } : {}) })
    }
    throw new TransportError("network", `browser ${what}: ${e instanceof Error ? e.message : String(e)}`, { origin: e })
  }

  /** One tool call, through the proxy when there is one. An error result becomes a `TransportError`. */
  async function call(tool: string, args: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<McpToolResult> {
    let result: McpToolResult
    try {
      result = proxy
        ? await client.callTool(proxy.tool, { alias: proxy.alias, toolName: tool, args }, { timeoutMs, signal })
        : await client.callTool(tool, args, { timeoutMs, signal })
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

  function known(page: BrowserPage): { tab: string; url: string } {
    const entry = tabs.get(page.id)
    if (!entry) throw new TransportError("network", `browser page ${page.id} was not opened by this transport (or is already closed)`)
    return entry
  }

  async function select(tab: string, signal?: AbortSignal): Promise<void> {
    if (!tools.selectTab || !profile.args.selectTab || selected === tab) return
    await call(tools.selectTab, profile.args.selectTab(tab, instance), navTimeout, signal)
    selected = tab
  }

  function wrap(script: string): string {
    return profile.script === "expression" ? `(async () => {\n${script}\n})()` : `async () => {\n${script}\n}`
  }

  async function run<T>(entry: { tab: string }, script: string, signal?: AbortSignal): Promise<T> {
    await select(entry.tab, signal)
    const result = await call(tools.evaluate, profile.args.evaluate(entry.tab, wrap(script), instance), evalTimeout, signal)
    return profile.value(result) as T
  }

  async function navigate(entry: { tab: string; url: string }, url: string, signal?: AbortSignal): Promise<void> {
    await select(entry.tab, signal)
    await call(tools.navigate, profile.args.navigate(entry.tab, url, instance), navTimeout, signal)
    entry.url = url
  }

  async function assertNoChallenge(page: BrowserPage, entry: { tab: string; url: string }, signal?: AbortSignal): Promise<void> {
    const found = await run<{ challenge?: boolean; marker?: string } | null>(entry, CHALLENGE_SCRIPT, signal)
    if (found?.challenge) {
      throw new TransportError("challenge", `verification page detected on ${entry.url} (${found.marker ?? "marker"}); not bypassed`, { url: entry.url })
    }
  }

  function takePage(): void {
    if (used >= maxPages) throw new TransportError("blocked", `page cap reached (${maxPages} pages in this run)`)
    used++
  }

  async function closeTab(id: string): Promise<void> {
    const entry = tabs.get(id)
    if (!entry) return
    await call(tools.closeTab, profile.args.closeTab(entry.tab, instance), navTimeout)
    // Kept until the tool succeeded, so a failed close can be retried (`closeAll`).
    tabs.delete(id)
    if (selected === entry.tab) selected = undefined
  }

  return {
    async open(url) {
      if (!originOf(url) && url !== "about:blank") throw new TransportError("blocked", `cannot open ${url}: only http and https pages`)
      takePage()
      await pause()
      const created = await call(tools.newTab, profile.args.newTab(instance), navTimeout)
      const tab = profile.tabId(created)
      if (!tab) throw new TransportError("network", `browser ${tools.newTab}: the result carries no tab id`)
      // Id of the page handed out: unique even when the browser reuses tab ids.
      const id = `${tab}#${used}`
      const entry = { tab, url: "about:blank" }
      tabs.set(id, entry)
      const page: BrowserPage = { id, url }
      try {
        if (url !== "about:blank") {
          await navigate(entry, url)
          await assertNoChallenge(page, entry)
        }
        return page
      } catch (e) {
        // The caller never receives the page, so it cannot close it.
        await closeTab(id).catch(() => undefined)
        throw e
      }
    },

    async evaluate<T>(page: BrowserPage, script: string): Promise<T> {
      return run<T>(known(page), script)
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
        await assertNoChallenge(page, entry, request.signal)
      }
      const headers = Object.fromEntries(Object.entries(request.headers ?? {}).filter(([k]) => k.toLowerCase() !== "cookie"))
      const r = await run<InPageFetchResult>(entry, fetchScript(request.url, method, headers, maxBodyChars), request.signal)
      if (!r || !r.ok) {
        throw new TransportError("blocked", `in-page fetch of ${request.url} failed (cross-origin or CORS): ${r?.error ?? "no detail"}`, { url: request.url })
      }
      if (r.tooLarge) throw new TransportError("empty", `response of ${request.url} is larger than ${maxBodyChars} characters`, { url: request.url })
      const status = r.status ?? 0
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
        if (i > 0) await pause()
        await run(entry, `window.scrollBy(0, ${pixels > 0 ? pixels : "window.innerHeight"}); return true;`)
      }
    },

    async waitFor(page: BrowserPage, opts: BrowserWaitOptions) {
      const entry = known(page)
      if (!opts.selector && !opts.predicate) throw new TransportError("network", "waitFor needs a selector or a predicate")
      const timeoutMs = opts.timeoutMs ?? 15_000
      const check = opts.selector
        ? `return document.querySelector(${JSON.stringify(opts.selector)}) !== null;`
        : `return Boolean(await (async () => {\n${opts.predicate}\n})());`
      const startedAt = clock.now()
      for (;;) {
        if (await run<boolean>(entry, check)) return
        if (clock.now() - startedAt >= timeoutMs) {
          throw new TransportError("empty", `timed out after ${timeoutMs} ms waiting for ${opts.selector ?? "the predicate"}`)
        }
        await clock.sleep(Math.min(250, Math.max(1, timeoutMs - (clock.now() - startedAt))))
      }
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
    },

    openPages: () => [...tabs.entries()].map(([id, e]) => ({ id, url: e.url })),
    pagesUsed: () => used,
  }
}
