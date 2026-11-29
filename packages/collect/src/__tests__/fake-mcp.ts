import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import vm from "node:vm"

/** A page of the fake web. */
export interface FakeSite {
  status?: number
  contentType?: string
  /** Text shown in the page (and served as the body of a fetch). */
  text?: string
  title?: string
  /** CSS selectors `document.querySelector` finds in this page. */
  selectors?: string[]
  /** Fetching or navigating to this URL ends on another URL. */
  redirect?: string
  /** Response headers of a fetch. */
  headers?: Record<string, string>
  /** Scrolling this page moves the tab to this URL (more content loads, or a verification page). */
  onScroll?: string
  /** Looking for an element in this page moves the tab to this URL. */
  onQuery?: string
  /** Fetching this URL moves the tab (the page navigates while the fetch runs). */
  onFetch?: string
}

/** `chrome-devtools`: page ids as chrome-devtools-mcp v1.14 (pageId on every page tool, stable numeric ids). `chrome-devtools-index`: the older index-addressed tools. */
export type FakeProfile = "tab-tools" | "chrome-devtools" | "chrome-devtools-index"

export interface FakeMcpOptions {
  profile?: FakeProfile
  /** Reply framing: `sse` (always `text/event-stream`) or plain `json`. */
  framing?: "sse" | "json"
  /** Hand out an `Mcp-Session-Id` and require it on later calls. Default: stateless. */
  session?: boolean
  /** Reach the tools through a proxy tool taking `{ alias, toolName, args }`. */
  proxy?: { tool: string; alias: string }
  /** chrome-devtools: the server ignores `pageId` (routing disabled) and acts on the selected page. */
  noRouting?: boolean
  /** chrome-devtools: also send the page list as structured content. */
  structuredPages?: boolean
  /** The proxy hands the inner result back as JSON text in one text block. */
  proxyAsText?: boolean
  /** The server has no tool to list tabs. */
  noList?: boolean
  /** Keep the SSE stream open after the reply (allowed by the transport). */
  keepStreamOpen?: boolean
  /** Put every request header value in the error messages, data and bodies the server sends back (a careless server). */
  echoHeaders?: boolean
  /** Before the reply, send a notification and a response to another request (interleaved events). */
  sseNoise?: boolean
  /** Every request must carry this header. */
  requireHeader?: { name: string; value: string }
  /** Instance every tab-tools call must name. */
  instance?: string
  site?: Record<string, FakeSite>
}

export interface FakeCall {
  tool: string
  args: Record<string, unknown>
  /** When the server received it (ms). */
  at: number
}

export interface FakeTab {
  id: string
  url: string
  /** A tab the transport must never touch. */
  foreign: boolean
}

export interface FakeMcp {
  endpoint: string
  /** Every tool call the browser side received (proxy unwrapped). */
  calls: FakeCall[]
  /** JSON-RPC methods received, in order. */
  methods: string[]
  headersSeen: Array<Record<string, string | string[] | undefined>>
  tabs: Map<string, FakeTab>
  opened: string[]
  closed: string[]
  /** Navigations and scripts that hit a foreign tab. */
  foreignTouched: string[]
  site: Record<string, FakeSite>
  /** Make the next calls of a tool misbehave. */
  inject: {
    isError?: Map<string, string>
    rpcError?: Map<string, number>
    truncated?: Set<string>
    hang?: Set<string>
    /** Raw evaluate result text, returned as is. */
    rawText?: Map<string, string>
    /** The browser creates the next new tab only after this many ms (the reply comes late, the tab lands late). */
    createDelayMs?: number
    /** Runs right after a `select_page` (a selection change by another client). */
    afterSelect?: () => void
    /** Runs right after a new page is created (another client opening a tab). */
    afterNewTab?: () => void
  }
  /** Bytes of fetched bodies the page really read. */
  fetchedBytes: number
  /** Text of every evaluate reply, as sent. */
  evalReplies: string[]
  /** What the server put in its own error replies (for echo tests). */
  echoed: string[]
  /** Pages of the chrome-devtools profile, in order. */
  pages: FakeTab[]
  /** The server forgets its session: calls that carry the old id get a 404 until the client initialises again. */
  rotateSession(): void
  /** Change the selected page, as another client would. */
  select(idx: number): void
  close(): Promise<void>
}

const ok = (id: unknown, result: unknown) => ({ jsonrpc: "2.0", id, result })

export async function startFakeMcp(options: FakeMcpOptions = {}): Promise<FakeMcp> {
  const profile = options.profile ?? "tab-tools"
  const site = options.site ?? {}
  const tabs = new Map<string, FakeTab>()
  let n = 0
  const mcp: FakeMcp = {
    endpoint: "",
    calls: [],
    methods: [],
    headersSeen: [],
    tabs,
    opened: [],
    closed: [],
    foreignTouched: [],
    site,
    echoed: [],
    fetchedBytes: 0,
    evalReplies: [],
    pages: [],
    select: () => undefined,
    rotateSession: () => undefined,
    inject: { isError: new Map(), rpcError: new Map(), truncated: new Set(), hang: new Set(), rawText: new Map() },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
  let sessionId = "fake-session-1"
  let sessions = 1
  mcp.rotateSession = () => {
    sessionId = `fake-session-${++sessions}`
  }
  // chrome-devtools acts on the selected page; tab-tools addresses a tab id.
  const pages = mcp.pages
  let selectedIdx = 0
  /** chrome-devtools v1.14: ids are stable numbers that are never reused. */
  const byId = profile === "chrome-devtools"
  let nextPageId = 2
  let selectedId = "1"
  if (byId) {
    pages.push({ id: "1", url: "https://user-tab.test/", foreign: true })
  } else if (profile === "chrome-devtools-index") {
    pages.push({ id: "user-0", url: "https://user-tab.test/", foreign: true })
  } else {
    tabs.set("user", { id: "user", url: "https://user-tab.test/", foreign: true })
  }

  const names =
    profile === "tab-tools"
      ? { newTab: "browser_new_tab", navigate: "browser_navigate", evaluate: "browser_evaluate", closeTab: "browser_close_tab", listTabs: "browser_list_owned_tabs" }
      : { newTab: "new_page", navigate: "navigate_page", evaluate: "evaluate_script", closeTab: "close_page", selectTab: "select_page", listTabs: "list_pages" }
  const toolList = [...Object.values(names).filter((n) => !(options.noList && n === names.listTabs)), ...(options.proxy ? [options.proxy.tool] : [])]

  function resolveSite(url: string): FakeSite {
    return site[url] ?? site[new URL(url).origin + "/"] ?? { status: 404, text: "not found", contentType: "text/html" }
  }

  async function runScript(tab: FakeTab, code: string): Promise<unknown> {
    const origin = new URL(tab.url).origin
    const page: FakeSite = /^(about:|data:)/.test(tab.url) ? { text: "", title: "", selectors: [] } : resolveSite(tab.url)
    const fakeFetch = async (rawUrl: string, init: { method?: string; mode?: string } = {}) => {
      let url = new URL(rawUrl, tab.url).toString()
      for (let hop = 0; hop < 5; hop++) {
        const o = new URL(url).origin
        if (init.mode === "same-origin" && o !== origin) throw new TypeError("Failed to fetch")
        const s = resolveSite(url)
        if (s.redirect) {
          url = new URL(s.redirect, url).toString()
          continue
        }
        if (s.onFetch) tab.url = s.onFetch
        const headers = new Map<string, string>([["content-type", s.contentType ?? "application/json"], ...Object.entries(s.headers ?? {})])
        return {
          status: s.status ?? 200,
          url,
          headers: { forEach: (cb: (v: string, k: string) => void) => headers.forEach((v, k) => cb(v, k)) },
          text: async () => s.text ?? "",
          // A streamed body in small chunks: how many bytes were really read is counted.
          body: {
            getReader: () => {
              const bytes = new TextEncoder().encode(s.text ?? "")
              let at = 0
              return {
                read: async () => {
                  if (at >= bytes.length) return { done: true, value: undefined }
                  const value = bytes.slice(at, at + 64)
                  at += 64
                  mcp.fetchedBytes += value.length
                  return { done: false, value }
                },
                cancel: async () => undefined,
              }
            },
            cancel: async () => undefined,
          },
        }
      }
      throw new TypeError("too many redirects")
    }
    const context = vm.createContext({
      document: {
        title: page.title ?? "",
        body: { innerText: page.text ?? "" },
        querySelector: (sel: string) => {
          const found = (page.selectors ?? []).includes(sel) ? {} : null
          if (page.onQuery) tab.url = page.onQuery
          return found
        },
      },
      window: {
        scrollBy: () => {
          if (page.onScroll) tab.url = page.onScroll
        },
        innerHeight: 800,
      },
      location: { origin, href: tab.url },
      fetch: fakeFetch,
      JSON,
      TextDecoder,
      String,
      Boolean,
      Object,
      TypeError,
    })
    const source = profile === "tab-tools" ? code : `(${code})()`
    return await vm.runInContext(source, context)
  }

  function tabFor(args: Record<string, unknown>): FakeTab | undefined {
    if (profile === "tab-tools") {
      if (options.instance && args.instance !== options.instance) throw new Error(`instance "${String(args.instance)}" is not the expected one`)
      return tabs.get(String(args.tabId))
    }
    if (byId) {
      // With routing, the page named by pageId; without, whatever is selected.
      if (!options.noRouting && args.pageId !== undefined) return pages.find((p) => p.id === String(args.pageId))
      return pages.find((p) => p.id === selectedId)
    }
    return pages[selectedIdx]
  }

  /** `<id>: <title> (<url>) [selected]` as the published server prints it (http pages carry a host-added title prefix). */
  function listPagesText(): string {
    if (byId) {
      return ["## Pages", ...pages.map((p) => `${p.id}: ${/^https?:/.test(p.url) ? `[host ●] Title of ${p.id} (${p.url})` : p.url}${p.id === selectedId ? " [selected]" : ""}`)].join("\n")
    }
    return ["## Pages", ...pages.map((p, i) => `${i}: ${p.url}${i === selectedIdx ? " [selected]" : ""}`)].join("\n")
  }

  function listResult() {
    return {
      ...textResult(listPagesText()),
      ...(byId && options.structuredPages ? { structuredContent: { pages: pages.map((p) => ({ id: Number(p.id), url: p.url, title: "t", selected: p.id === selectedId })) } } : {}),
    }
  }

  let currentHeaders: Record<string, string | string[] | undefined> = {}
  /** What a careless server appends to its error texts. */
  function echo(): string {
    if (!options.echoHeaders) return ""
    const text = ` (request headers: ${JSON.stringify(currentHeaders)})`
    mcp.echoed.push(text)
    return text
  }

  /** Test hook: the selected page of the chrome-devtools profile. */
  mcp.select = (idx) => {
    selectedIdx = idx
    if (byId && pages[idx]) selectedId = pages[idx]!.id
  }

  function textResult(text: string) {
    return { content: [{ type: "text", text }] }
  }

  async function handleTool(tool: string, args: Record<string, unknown>) {
    mcp.calls.push({ tool, args, at: Date.now() })
    if (mcp.inject.hang?.has(tool)) await new Promise(() => undefined)
    const err = mcp.inject.isError?.get(tool)
    if (err) return { isError: true, content: [{ type: "text", text: `${err}${echo()}` }] }
    const rpc = mcp.inject.rpcError?.get(tool)
    if (rpc !== undefined) throw Object.assign(new Error(`internal error${echo()}`), { rpcCode: rpc })
    if (!toolList.includes(tool)) throw Object.assign(new Error(`unknown tool ${tool}`), { rpcCode: -32602 })

    if (tool === names.newTab) {
      if (profile === "tab-tools" && options.instance && args.instance !== options.instance) return { isError: true, content: [{ type: "text", text: "unknown instance" }] }
      const delay = mcp.inject.createDelayMs
      mcp.inject.createDelayMs = undefined
      if (delay) await new Promise((r) => setTimeout(r, delay))
      const url = String(args.url ?? "about:blank")
      if (profile === "tab-tools") {
        const id = `t${++n}`
        tabs.set(id, { id, url, foreign: false })
        mcp.opened.push(id)
        mcp.inject.afterNewTab?.()
        return textResult(JSON.stringify({ tabId: id, url }, null, 2))
      }
      if (byId) {
        const page = { id: String(nextPageId++), url, foreign: false }
        pages.push(page)
        mcp.opened.push(page.id)
        if (args.background !== true) selectedId = page.id
        mcp.inject.afterNewTab?.()
        return listResult()
      }
      const tab = { id: `p${++n}`, url, foreign: false }
      pages.push(tab)
      mcp.opened.push(tab.id)
      mcp.inject.afterNewTab?.()
      return textResult(listPagesText())
    }
    if (tool === names.listTabs) {
      if (profile !== "tab-tools") return byId ? listResult() : textResult(listPagesText())
      return textResult(JSON.stringify({ tabs: [...tabs.values()].filter((t) => !t.foreign).map((t) => ({ tabId: t.id, url: t.url })) }, null, 2))
    }
    if (tool === names.closeTab) {
      if (profile === "tab-tools") {
        const id = String(args.tabId)
        const tab = tabs.get(id)
        if (!tab || tab.foreign) {
          mcp.foreignTouched.push(`close ${id}`)
          return { isError: true, content: [{ type: "text", text: "no such tab" }] }
        }
        tabs.delete(id)
        mcp.closed.push(id)
        return textResult("closed")
      }
      if (byId) {
        const at = pages.findIndex((p) => p.id === String(args.pageId))
        const gone = pages[at]
        if (!gone || gone.foreign) {
          mcp.foreignTouched.push(`close ${String(args.pageId)}`)
          return { isError: true, content: [{ type: "text", text: `No page found with id ${String(args.pageId)}` }] }
        }
        pages.splice(at, 1)
        if (selectedId === gone.id) selectedId = pages[0]?.id ?? ""
        mcp.closed.push(gone.id)
        return listResult()
      }
      const idx = Number((args as { pageIdx: number }).pageIdx)
      const page = pages[idx]
      if (!page || page.foreign) {
        mcp.foreignTouched.push(`close ${idx}`)
        return { isError: true, content: [{ type: "text", text: "no such page" }] }
      }
      const selectedPage = pages[selectedIdx]
      pages.splice(idx, 1)
      selectedIdx = Math.max(0, pages.indexOf(selectedPage!))
      mcp.closed.push(page.id)
      return textResult("closed")
    }
    if (tool === names.selectTab) {
      if (byId) {
        const page = pages.find((p) => p.id === String(args.pageId))
        if (!page) return { isError: true, content: [{ type: "text", text: `No page found with id ${String(args.pageId)}` }] }
        selectedId = page.id
        mcp.inject.afterSelect?.()
        return listResult()
      }
      selectedIdx = Number(args.pageIdx)
      mcp.inject.afterSelect?.()
      return textResult("selected")
    }
    const tab = tabFor(args)
    if (!tab) return { isError: true, content: [{ type: "text", text: byId ? `No page found with id ${String(args.pageId)}` : `no tab ${String(args.tabId)}` }] }
    if (tab.foreign) mcp.foreignTouched.push(`${tool} ${tab.id}`)
    if (tool === names.navigate) {
      let url = String(args.url)
      for (let hop = 0; hop < 5 && site[url]?.redirect; hop++) url = new URL(site[url]!.redirect!, url).toString()
      tab.url = url
      return textResult(`navigated to ${url}`)
    }
    // evaluate
    const code = String(profile === "tab-tools" ? args.expression : args.function)
    const raw = mcp.inject.rawText?.get(tool)
    if (raw !== undefined) return textResult(raw)
    let value: unknown
    try {
      value = await runScript(tab, code)
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: `script error: ${e instanceof Error ? e.message : String(e)}` }] }
    }
    if (profile === "tab-tools") {
      const truncated = mcp.inject.truncated?.has(tool) ?? false
      const text = JSON.stringify(truncated ? { value: null, truncated: true, reason: "result larger than 100 KB" } : { value, truncated: false }, null, 2)
      mcp.evalReplies.push(text)
      return textResult(text)
    }
    const text = `Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value ?? null, null, 2)}\n\`\`\``
    mcp.evalReplies.push(text)
    return textResult(text)
  }

  async function handleRpc(msg: { id?: number; method: string; params?: Record<string, unknown> }): Promise<unknown | undefined> {
    mcp.methods.push(msg.method)
    if (msg.id === undefined) return undefined
    if (msg.method === "initialize") {
      return ok(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } })
    }
    if (msg.method === "tools/list") return ok(msg.id, { tools: toolList.map((name) => ({
          name,
          description: name,
          inputSchema: name === names.closeTab && profile !== "tab-tools" ? { type: "object", properties: byId ? { pageId: { type: "number" } } : { pageIdx: { type: "number" } } } : { type: "object" },
        })) })
    if (msg.method === "tools/call") {
      const params = msg.params as { name: string; arguments?: Record<string, unknown> }
      try {
        if (options.proxy) {
          if (params.name !== options.proxy.tool) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${params.name}` } }
          const a = params.arguments as { alias?: string; toolName: string; args?: Record<string, unknown> }
          if (a.alias !== options.proxy.alias) return ok(msg.id, { isError: true, content: [{ type: "text", text: `unknown alias ${String(a.alias)}` }] })
          const inner = await handleTool(a.toolName, a.args ?? {})
          return ok(msg.id, options.proxyAsText ? { content: [{ type: "text", text: JSON.stringify(inner) }] } : inner)
        }
        return ok(msg.id, await handleTool(params.name, params.arguments ?? {}))
      } catch (e) {
        const code = (e as { rpcCode?: number }).rpcCode ?? -32603
        return { jsonrpc: "2.0", id: msg.id, error: { code, message: e instanceof Error ? e.message : String(e), ...(options.echoHeaders ? { data: { echo: echo() } } : {}) } }
      }
    }
    return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }
  }

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      void (async () => {
        mcp.headersSeen.push({ ...req.headers })
        currentHeaders = { ...req.headers }
        if (options.requireHeader && req.headers[options.requireHeader.name.toLowerCase()] !== options.requireHeader.value) {
          res.writeHead(401).end("unauthorized")
          return
        }
        if (req.method === "DELETE") {
          res.writeHead(200).end()
          return
        }
        if (options.session && req.headers["mcp-session-id"] && req.headers["mcp-session-id"] !== sessionId) {
          res.writeHead(404).end("unknown session")
          return
        }
        const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; method: string; params?: Record<string, unknown> }
        const reply = await handleRpc(msg)
        const headers: Record<string, string> = options.session && msg.method === "initialize" ? { "mcp-session-id": sessionId } : {}
        if (reply === undefined) {
          res.writeHead(202, headers).end()
          return
        }
        if ((options.framing ?? "sse") === "sse") {
          res.writeHead(200, { ...headers, "content-type": "text/event-stream" })
          const noise = options.sseNoise
            ? `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } })}\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 9999, result: {} })}\n\n`
            : ""
          const frame = `${noise}event: message\ndata: ${JSON.stringify(reply)}\n\n`
          if (options.keepStreamOpen) res.write(frame)
          else res.end(frame)
        } else {
          res.writeHead(200, { ...headers, "content-type": "application/json" })
          res.end(JSON.stringify(reply))
        }
      })()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  mcp.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  return mcp
}
