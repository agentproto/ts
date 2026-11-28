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
  /** Fetching this URL answers a redirect to another URL. */
  redirect?: string
}

export type FakeProfile = "tab-tools" | "chrome-devtools"

export interface FakeMcpOptions {
  profile?: FakeProfile
  /** Reply framing: `sse` (always `text/event-stream`) or plain `json`. */
  framing?: "sse" | "json"
  /** Hand out an `Mcp-Session-Id` and require it on later calls. Default: stateless. */
  session?: boolean
  /** Reach the tools through a proxy tool taking `{ alias, toolName, args }`. */
  proxy?: { tool: string; alias: string }
  /** Keep the SSE stream open after the reply (allowed by the transport). */
  keepStreamOpen?: boolean
  /** Every request must carry this header. */
  requireHeader?: { name: string; value: string }
  /** Instance every tab-tools call must name. */
  instance?: string
  site?: Record<string, FakeSite>
}

export interface FakeCall {
  tool: string
  args: Record<string, unknown>
}

interface FakeTab {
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
  }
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
    inject: { isError: new Map(), rpcError: new Map(), truncated: new Set(), hang: new Set(), rawText: new Map() },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
  const sessionId = "fake-session-1"
  // chrome-devtools acts on the selected page; tab-tools addresses a tab id.
  const pages: FakeTab[] = []
  let selectedIdx = 0
  if (profile === "chrome-devtools") {
    const foreign = { id: "0", url: "https://user-tab.test/", foreign: true }
    pages.push(foreign)
    tabs.set("0", foreign)
  } else {
    tabs.set("user", { id: "user", url: "https://user-tab.test/", foreign: true })
  }

  const names =
    profile === "tab-tools"
      ? { newTab: "browser_new_tab", navigate: "browser_navigate", evaluate: "browser_evaluate", closeTab: "browser_close_tab" }
      : { newTab: "new_page", navigate: "navigate_page", evaluate: "evaluate_script", closeTab: "close_page", selectTab: "select_page" }
  const toolList = [...Object.values(names), ...(options.proxy ? [options.proxy.tool] : [])]

  function resolveSite(url: string): FakeSite {
    return site[url] ?? site[new URL(url).origin + "/"] ?? { status: 404, text: "not found", contentType: "text/html" }
  }

  async function runScript(tab: FakeTab, code: string): Promise<unknown> {
    const origin = new URL(tab.url).origin
    const page = tab.url === "about:blank" ? { text: "", title: "", selectors: [] } : resolveSite(tab.url)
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
        const headers = new Map<string, string>([["content-type", s.contentType ?? "application/json"]])
        return {
          status: s.status ?? 200,
          url,
          headers: { forEach: (cb: (v: string, k: string) => void) => headers.forEach((v, k) => cb(v, k)) },
          text: async () => s.text ?? "",
        }
      }
      throw new TypeError("too many redirects")
    }
    const context = vm.createContext({
      document: {
        title: page.title ?? "",
        body: { innerText: page.text ?? "" },
        querySelector: (sel: string) => ((page.selectors ?? []).includes(sel) ? {} : null),
      },
      window: { scrollBy: () => undefined, innerHeight: 800 },
      location: { origin, href: tab.url },
      fetch: fakeFetch,
      JSON,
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
    return pages[selectedIdx]
  }

  function textResult(text: string) {
    return { content: [{ type: "text", text }] }
  }

  async function handleTool(tool: string, args: Record<string, unknown>) {
    mcp.calls.push({ tool, args })
    if (mcp.inject.hang?.has(tool)) await new Promise(() => undefined)
    const err = mcp.inject.isError?.get(tool)
    if (err) return { isError: true, content: [{ type: "text", text: err }] }
    const rpc = mcp.inject.rpcError?.get(tool)
    if (rpc !== undefined) throw Object.assign(new Error("internal error"), { rpcCode: rpc })
    if (!toolList.includes(tool)) throw Object.assign(new Error(`unknown tool ${tool}`), { rpcCode: -32602 })

    if (tool === names.newTab) {
      if (profile === "tab-tools") {
        if (options.instance && args.instance !== options.instance) return { isError: true, content: [{ type: "text", text: "unknown instance" }] }
        const id = `t${++n}`
        tabs.set(id, { id, url: "about:blank", foreign: false })
        mcp.opened.push(id)
        return textResult(JSON.stringify({ tabId: id, url: "about:blank" }, null, 2))
      }
      const tab = { id: String(pages.length), url: "about:blank", foreign: false }
      pages.push(tab)
      tabs.set(tab.id, tab)
      mcp.opened.push(tab.id)
      return textResult(["## Pages", ...pages.map((p, i) => `${i}: ${p.url}${i === selectedIdx ? " [selected]" : ""}`)].join("\n"))
    }
    if (tool === names.closeTab) {
      const id = profile === "tab-tools" ? String(args.tabId) : String((args as { pageIdx: number }).pageIdx)
      const tab = tabs.get(id)
      if (!tab || tab.foreign) {
        mcp.foreignTouched.push(`close ${id}`)
        return { isError: true, content: [{ type: "text", text: "no such tab" }] }
      }
      tabs.delete(id)
      mcp.closed.push(id)
      if (profile === "chrome-devtools") {
        pages.splice(Number(id), 1)
        selectedIdx = Math.min(selectedIdx, pages.length - 1)
      }
      return textResult("closed")
    }
    if (tool === names.selectTab) {
      selectedIdx = Number(args.pageIdx)
      return textResult("selected")
    }
    const tab = tabFor(args)
    if (!tab) return { isError: true, content: [{ type: "text", text: `no tab ${String(args.tabId)}` }] }
    if (tab.foreign) mcp.foreignTouched.push(`${tool} ${tab.id}`)
    if (tool === names.navigate) {
      const url = String(args.url)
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
      return textResult(JSON.stringify(truncated ? { value: null, truncated: true, reason: "result larger than 100 KB" } : { value, truncated: false }, null, 2))
    }
    return textResult(`Script ran on page and returned:\n\`\`\`json\n${JSON.stringify(value ?? null, null, 2)}\n\`\`\``)
  }

  async function handleRpc(msg: { id?: number; method: string; params?: Record<string, unknown> }): Promise<unknown | undefined> {
    mcp.methods.push(msg.method)
    if (msg.id === undefined) return undefined
    if (msg.method === "initialize") {
      return ok(msg.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "0" } })
    }
    if (msg.method === "tools/list") return ok(msg.id, { tools: toolList.map((name) => ({ name, description: name, inputSchema: { type: "object" } })) })
    if (msg.method === "tools/call") {
      const params = msg.params as { name: string; arguments?: Record<string, unknown> }
      try {
        if (options.proxy) {
          if (params.name !== options.proxy.tool) return { jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${params.name}` } }
          const a = params.arguments as { alias?: string; toolName: string; args?: Record<string, unknown> }
          if (a.alias !== options.proxy.alias) return ok(msg.id, { isError: true, content: [{ type: "text", text: `unknown alias ${String(a.alias)}` }] })
          return ok(msg.id, await handleTool(a.toolName, a.args ?? {}))
        }
        return ok(msg.id, await handleTool(params.name, params.arguments ?? {}))
      } catch (e) {
        const code = (e as { rpcCode?: number }).rpcCode ?? -32603
        return { jsonrpc: "2.0", id: msg.id, error: { code, message: e instanceof Error ? e.message : String(e) } }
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
          const frame = `event: message\ndata: ${JSON.stringify(reply)}\n\n`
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
